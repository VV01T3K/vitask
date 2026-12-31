import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import {
  Client,
  type OAuthClientProvider,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { Agent, Coach, Events, layerInProcess, layerModel, scripted } from "@vitask/coach";
import { betterAuth } from "better-auth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";

import { connectedAgent, disconnectAgent, listAgents } from "../src/agents.ts";
import { type Auth, authOptions } from "../src/auth.ts";
import { MIGRATIONS } from "../src/d1-migrations.ts";
import { handleMcp } from "../src/mcp.ts";
import { type ToolName, TOOLS } from "../src/tools.ts";
import { deleteUnusedClients } from "../src/usage.ts";

const APP = "https://app.test";
const CALLBACK = "http://127.0.0.1:4111/callback";
const settings = {
  appUrl: APP,
  secret: "test-secret-0123456789abcdef0123456789",
  cookieSecret: "test",
  extraOrigins: [],
};

const db = new DatabaseSync(":memory:");
for (const [, sql] of MIGRATIONS) db.exec(sql);
const auth: Auth = betterAuth(authOptions(settings, db));

const runtime = ManagedRuntime.make(
  layerInProcess(Coach.layer).pipe(
    Layer.provide([
      SqliteClient.layer({ filename: ":memory:" }),
      layerModel(scripted(() => "Nice work.")),
      Layer.succeed(Events, { publish: () => Effect.void }),
    ]),
  ),
);
afterAll(() => runtime.dispose());

/** Stands in for the workspace objects: one coach, for the workspace the account owns. */
const workspaces = {
  getByName(name: string) {
    expect(name).toBe("ada-workspace");
    return {
      runTool: (agentName: string, tool: ToolName, input: unknown) =>
        runtime.runPromise(
          (TOOLS[tool].run as (input: unknown) => Effect.Effect<unknown, never, Coach>)(input).pipe(
            Effect.map((answer) => ({ ok: true, answer: JSON.stringify(answer) })),
            Effect.catch(({ error }: { error: { message: string } }) =>
              Effect.succeed({ ok: false, answer: error.message }),
            ),
            Effect.provideService(Agent, { name: agentName }),
          ),
        ),
    };
  },
} as unknown as Parameters<typeof handleMcp>[3];

let requests = 0;
/** The Worker's routes that agents' apps use. Every request has its own address, for the rate limits. */
const serve = async (input: string | URL | Request, init?: RequestInit) => {
  const request = new Request(input, init);
  request.headers.set("cf-connecting-ip", `203.0.113.${++requests % 250}`);
  return new URL(request.url).pathname === "/mcp"
    ? handleMcp(request, auth, APP, workspaces, undefined)
    : auth.handler(request);
};

/** An agent's app: it keeps its registration and tokens, and hands the sign-in to a browser. */
class App implements OAuthClientProvider {
  redirectUrl = CALLBACK;
  authorizationUrl: URL | undefined;
  private registration: Awaited<ReturnType<OAuthClientProvider["clientInformation"]>>;
  private saved: Awaited<ReturnType<OAuthClientProvider["tokens"]>>;
  private verifier = "";
  readonly clientMetadata: OAuthClientProvider["clientMetadata"];
  constructor(name: string) {
    this.clientMetadata = {
      client_name: name,
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    };
  }
  clientInformation() {
    return this.registration;
  }
  saveClientInformation(registration: NonNullable<App["registration"]>) {
    this.registration = registration;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(tokens: NonNullable<App["saved"]>) {
    this.saved = tokens;
  }
  invalidateCredentials() {
    this.saved = undefined;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    return this.verifier;
  }
}

const connect = async (app: App, mode: "auto" | "legacy" = "auto") => {
  const transport = new StreamableHTTPClientTransport(new URL(`${APP}/mcp`), {
    authProvider: app,
    fetch: serve,
  });
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode } });
  try {
    await client.connect(transport);
  } catch (error) {
    if (error instanceof UnauthorizedError) return { client: undefined, transport };
    throw error;
  }
  return { client, transport };
};

/** What the user does in the browser: opens the link, is sent to the consent page, and answers. */
async function answerConsent(url: URL, cookie: string, accept: boolean): Promise<URL> {
  const authorize = await serve(url, { headers: { Cookie: cookie }, redirect: "manual" });
  const page = new URL(authorize.headers.get("Location")!, APP);
  expect(page.pathname).toBe("/connect");
  const consent = await serve(`${APP}/api/auth/oauth2/consent`, {
    method: "POST",
    headers: { Cookie: cookie, Origin: APP, "Content-Type": "application/json" },
    body: JSON.stringify({ accept, oauth_query: page.search.slice(1) }),
  });
  const { url: back } = await consent.json<{ url: string }>();
  expect(back.startsWith(CALLBACK)).toBe(true);
  return new URL(back);
}

const signedIn = async (app: App, cookie: string, mode?: "auto" | "legacy") => {
  const { transport } = await connect(app, mode);
  const back = await answerConsent(app.authorizationUrl!, cookie, true);
  await transport.finishAuth(back.searchParams);
  return (await connect(app, mode)).client!;
};

const text = (result: unknown) =>
  (result as { content: { text: string }[] }).content.map((part) => part.text).join("");

let userId = "";
let cookie = "";
beforeAll(async () => {
  const context = await auth.$context;
  const now = new Date();
  // Straight into the database: accounts are otherwise only made with a passkey, which the browser test does.
  const user = await context.adapter.create<Record<string, unknown>, { id: string }>({
    model: "user",
    data: {
      name: "ada",
      email: "ada@passkey.placeholder.invalid",
      emailVerified: false,
      createdAt: now,
      updatedAt: now,
      workspaceId: "ada-workspace",
    },
  });
  userId = user.id;
  const { token } = await context.internalAdapter.createSession(userId);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(settings.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token));
  cookie = `${context.authCookies.sessionToken.name}=${encodeURIComponent(
    `${token}.${Buffer.from(signature).toString("base64")}`,
  )}`;
});

describe("connecting an agent", () => {
  it("tells an app without a token where to sign in", async () => {
    const refused = await serve(`${APP}/mcp`, { method: "POST" });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("WWW-Authenticate")).toContain(
      `${APP}/.well-known/oauth-protected-resource`,
    );
    const metadata = await serve(`${APP}/.well-known/oauth-protected-resource/mcp`);
    expect(await metadata.json()).toMatchObject({
      resource: `${APP}/mcp`,
      authorization_servers: [`${APP}/api/auth`],
      scopes_supported: ["workspace"],
    });
    const server = await serve(`${APP}/.well-known/oauth-authorization-server/api/auth`);
    expect(await server.json()).toMatchObject({
      issuer: `${APP}/api/auth`,
      client_id_metadata_document_supported: true,
    });
    expect((await serve(`${APP}/.well-known/openid-configuration`)).status).toBe(404);
  });

  it("sends a visitor who is not signed in to the sign-in page", async () => {
    const app = new App("Claude");
    await connect(app);
    const authorize = await serve(app.authorizationUrl!, { redirect: "manual" });
    expect(new URL(authorize.headers.get("Location")!, APP).pathname).toBe("/connect/sign-in");
  });

  it.each(["auto", "legacy"] as const)(
    "lets an allowed agent work, over the %s protocol",
    async (mode) => {
      const client = await signedIn(new App("Claude"), cookie, mode);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(Object.keys(TOOLS));
      for (const { inputSchema } of tools)
        expect(inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      const added = await client.callTool({
        name: "add_tasks",
        arguments: { tasks: [{ title: `Plan ${mode}`, steps: [{ title: "Book" }] }] },
      });
      expect(JSON.parse(text(added)).added).toMatchObject([
        { title: `Plan ${mode}` },
        { title: "Book" },
      ]);
      expect(text(await client.callTool({ name: "start_session" }))).toContain("active");
      const seen = JSON.parse(text(await client.callTool({ name: "get_workspace" })));
      expect(seen.tasks).toContainEqual(expect.objectContaining({ title: `Plan ${mode}` }));
      expect(text(await client.callTool({ name: "end_session" }))).toContain("Nice work.");
      const changes = await runtime.runPromise(Coach.use((coach) => coach.changes(3)));
      expect(changes).toMatchObject([
        { action: "session.ended" },
        { action: "session.started" },
        { agentName: "Claude", action: "task.created", title: `Plan ${mode} and 1 more` },
      ]);
    },
  );

  it("tells the agent what was wrong with a call", async () => {
    const client = await signedIn(new App("Claude"), cookie);
    const missing = await client.callTool({ name: "delete_task", arguments: { id: "nope" } });
    expect(missing).toMatchObject({ isError: true });
    expect(text(missing)).toBe("No task with id nope.");
    const extra = await client
      .callTool({ name: "add_tasks", arguments: { tasks: [{ title: "x", hack: 1 }] } })
      .then(
        (result) => JSON.stringify(result),
        (error: unknown) => String(error),
      );
    expect(extra).toContain("hack");
  });

  it("gives nothing to an agent the user turned down", async () => {
    const app = new App("Nosy");
    await connect(app);
    const back = await answerConsent(app.authorizationUrl!, cookie, false);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect((await listAgents(auth, userId)).map((agent) => agent.name)).not.toContain("Nosy");
  });

  it("disconnects at once, tokens included", async () => {
    const app = new App("Goner");
    const client = await signedIn(app, cookie);
    const agent = (await listAgents(auth, userId)).find((one) => one.name === "Goner")!;
    const { clientId } = db
      .prepare("SELECT clientId FROM oauthClient WHERE name = 'Goner'")
      .get() as { clientId: string };
    const refreshTokens = () =>
      (
        db
          .prepare("SELECT count(*) AS n FROM oauthRefreshToken WHERE clientId = ?")
          .get(clientId) as { n: number }
      ).n;
    expect(refreshTokens()).toBeGreaterThan(0);
    expect(await disconnectAgent(auth, "someone-else", agent.id)).toBe(false);
    expect(await disconnectAgent(auth, userId, agent.id)).toBe(true);
    expect(refreshTokens()).toBe(0);
    app.authorizationUrl = undefined;
    await expect(client.callTool({ name: "get_workspace" })).rejects.toThrow();
    expect(app.authorizationUrl).toBeDefined(); // it has to ask again
    expect(await connectedAgent(auth, userId, clientId)).toBeUndefined();
  });

  it("shows what an agent calls itself without tricks, and where its access goes", async () => {
    await signedIn(new App("\u202eedualC\n"), cookie);
    expect(await listAgents(auth, userId)).toContainEqual(
      expect.objectContaining({ name: "edualC", redirectUris: [CALLBACK] }),
    );
  });

  it("forgets the apps that nobody allows, after a day", async () => {
    await connect(new App("Passing by"));
    const names = () =>
      db
        .prepare("SELECT name FROM oauthClient")
        .all()
        .map((row) => row["name"]);
    const d1 = {
      prepare: (sql: string) => ({
        bind: (...values: SQLInputValue[]) => ({
          run: async () => db.prepare(sql).run(...values),
        }),
      }),
    } as unknown as D1Database;
    const DAY = 24 * 60 * 60_000;
    await deleteUnusedClients(d1, Date.now() + DAY - 60_000);
    expect(names()).toContain("Passing by");
    await deleteUnusedClients(d1, Date.now() + DAY + 60_000);
    expect(names()).not.toContain("Passing by");
    expect(names()).toContain("Claude");
  });

  it("does not turn a session into a token", async () => {
    const response = await serve(`${APP}/api/auth/token`, { headers: { Cookie: cookie } });
    expect(response.status).toBe(404);
  });
});
