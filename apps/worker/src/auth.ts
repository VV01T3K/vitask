import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { passkey } from "@better-auth/passkey";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt } from "better-auth/plugins";

import { type Accounts, workspaceForNewAccount } from "./identity.ts";

/** Everything the auth setup reads from the environment, already validated. */
export type AuthSettings = {
  /** The app's public URL; passkeys are bound to its hostname and origin. */
  readonly appUrl: string;
  readonly secret: string;
  /** Signs the anonymous workspace cookie, which sign-up reads to keep the visitor's data. */
  readonly cookieSecret: string;
  /** Other origins allowed to call the API (a UI dev server on another port). */
  readonly extraOrigins: readonly string[];
};

/** The address people give their agent. Tokens for agents are only good there. */
export const mcpUrl = (appUrl: string) => `${appUrl}/mcp`;
/** The one thing an agent can be allowed: to work in the user's workspace. */
export const AGENT_SCOPE = "workspace";

/**
 * Closes the live connections of a workspace that a session let in, or, with null, the anonymous cookie. A connection
 * is only checked when it opens, so whatever ends that right has to close it.
 */
export type CloseSockets = (workspaceId: string, sessionId: string | null) => Promise<void>;

type Adapter = {
  count(query: { model: string; where: { field: string; value: string }[] }): Promise<number>;
};

async function ownedBy(adapter: Adapter, workspaceId: string): Promise<boolean> {
  return (
    (await adapter.count({
      model: "user",
      where: [{ field: "workspaceId", value: workspaceId }],
    })) > 0
  );
}

/**
 * Better Auth with passkeys, users and sessions in D1. Each account names its workspace object with `workspaceId`;
 * the user-create hook is the one place that picks it, so a sign-up adopts the visitor's anonymous workspace.
 */
export function authOptions(
  settings: AuthSettings,
  database: BetterAuthOptions["database"],
  closeSockets: CloseSockets = async () => {},
) {
  const app = new URL(settings.appUrl);
  return {
    appName: "vitask",
    baseURL: app.origin,
    basePath: "/api/auth",
    secret: settings.secret,
    // Would turn a session into a token with the same signature as the agents' tokens.
    disabledPaths: ["/token"],
    // Its type also names database packages that are not installed here.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    database,
    trustedOrigins: [app.origin, ...settings.extraOrigins],
    user: {
      additionalFields: {
        workspaceId: { type: "string", required: true, input: false, unique: true },
      },
    },
    session: {
      // A signed copy of the session in a cookie: most API requests skip the D1 read. A revoked session keeps
      // working on another device for at most this long.
      cookieCache: { enabled: true, maxAge: 5 * 60 },
    },
    plugins: [
      passkey({
        rpID: app.hostname,
        rpName: "vitask",
        registration: {
          // Passkey-first sign-up: without a session the passkey creates the account. With one, it is added to it.
          requireSession: false,
          resolveUser: () => {
            const id = crypto.randomUUID().replaceAll("-", "");
            return { id, name: `vitask-${id.slice(0, 6)}`, displayName: "vitask" };
          },
          afterVerification: async ({ ctx, user }) => {
            const existing = await ctx.context.internalAdapter.findUserById(user.id);
            if (existing) return;
            const created = await ctx.context.internalAdapter.createUser(
              {
                name: user.name,
                // Better Auth requires an email; a passkey account has none. Same shape as its own placeholder
                // (RFC 6761 .invalid), never routable.
                email: `${user.id}@passkey.placeholder.invalid`,
                emailVerified: false,
              },
              { method: "passkey" },
            );
            return { userId: created.id };
          },
        },
      }),
      // Signs the agents' access tokens.
      jwt({ disableSettingJwtHeader: true }),
      // The sign-in for agents (OAuth 2.1): the web app shows the pages, the user signs in there and allows the agent.
      mcp({
        resource: mcpUrl(app.origin),
        loginPage: "/connect/sign-in",
        consentPage: "/connect",
        scopes: [AGENT_SCOPE, "offline_access"],
        // Agents' apps introduce themselves with a document at their own address (cimd below). Some, such as Cursor,
        // still register instead.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        // Nobody else has a reason to make clients.
        clientPrivileges: () => false,
      }),
      cimd({
        metadataProfile: "mcp-2026-07-28",
        // Fetches an address a stranger chose. Cloudflare, and workerd in the container, connect to public addresses
        // only and check that on the connection itself, so it cannot reach into a private network. `alchemy dev` does
        // connect to private ones, but serves this machine only.
        fetchClientMetadataResource: (input, init) => fetch(input, { ...init, redirect: "manual" }),
      }),
    ],
    databaseHooks: {
      user: {
        create: {
          before: async (user, ctx) => {
            if (!ctx) throw new Error("Accounts are only created through the auth endpoints");
            const cookie = ctx.request?.headers.get("Cookie") ?? ctx.headers?.get("Cookie") ?? null;
            const workspaceId = await workspaceForNewAccount(cookie, settings.cookieSecret, {
              owns: (id) => ownedBy(ctx.context.adapter, id),
            });
            return { data: { ...user, workspaceId } };
          },
          // From here on only the account's session reaches the workspace it took over.
          after: (user) => closeSockets(String(user["workspaceId"]), null),
        },
      },
      session: {
        delete: {
          after: async (session, ctx) => {
            if (!ctx) throw new Error("Sessions only end through the auth endpoints");
            const user = await ctx.context.adapter.findOne<{ workspaceId: string }>({
              model: "user",
              where: [{ field: "id", value: session.userId }],
            });
            if (user) await closeSockets(user.workspaceId, session.id);
          },
        },
      },
    },
    rateLimit: {
      enabled: true,
      // Per-isolate memory would not limit anything across Workers isolates.
      storage: "database",
      window: 60,
      max: 100,
      customRules: {
        // Also what creates accounts, each with a workspace of its own (see `mayOpenWorkspace` in usage.ts).
        "/passkey/verify-registration": { window: 60 * 60, max: 20 },
        "/passkey/*": { window: 60, max: 20 },
        // Each one is a row that anyone can make; an app registers once.
        "/oauth2/register": { window: 60 * 60, max: 20 },
      },
    },
    advanced: {
      useSecureCookies: app.protocol === "https:",
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    telemetry: { enabled: false },
  } satisfies BetterAuthOptions;
}

export type Auth = ReturnType<typeof betterAuth<ReturnType<typeof authOptions>>>;

export function createAuth(
  settings: AuthSettings,
  database: D1Database,
  closeSockets: CloseSockets,
): Auth {
  return betterAuth(authOptions(settings, database, closeSockets));
}

export function accountsFor(auth: Auth): Accounts {
  return {
    async session(request, fresh) {
      // Read only: refreshing the session and its cookies is the auth handler's job (the client calls it).
      const found = await auth.api.getSession({
        headers: request.headers,
        query: { disableRefresh: true, disableCookieCache: fresh },
      });
      if (!found) return undefined;
      const { session, user } = found;
      return {
        id: session.id,
        expiresAt: session.expiresAt.getTime(),
        workspaceId: user.workspaceId,
      };
    },
    async owns(workspaceId) {
      return ownedBy((await auth.$context).adapter, workspaceId);
    },
  };
}
