import {
  type ConnectedAgentsResponse,
  PROTOCOL_VERSION,
  WORKSPACE_HEADER,
  WS_PATH,
} from "@vitask/protocol";
import * as Effect from "effect/Effect";

import { agentFile, isAgentFile } from "./agent-files.ts";
import { disconnectAgent, listAgents } from "./agents.ts";
import { accountsFor, type Auth, type AuthSettings, createAuth } from "./auth.ts";
import { applyMigrations } from "./d1-migrations.ts";
import { authSettings, type Env, workspaceSettings } from "./env.ts";
import { apiError, originAllowed, withBodyUpTo, withSecurityHeaders } from "./http.ts";
import { resolveIdentity } from "./identity.ts";
import { handleMcp } from "./mcp.ts";
import { admit } from "./sockets.ts";
import { countFor, deleteUnusedClients, mayOpenWorkspace, visitorOf } from "./usage.ts";

export { WorkspaceObject } from "./workspace-object.ts";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const AUTH_PATH = "/api/auth";
/** Open to everyone, as MCP asks: how an agent's app introduces itself. */
const REGISTER_PATH = `${AUTH_PATH}/oauth2/register`;
/** Better Auth sets no limit, and stores much of what it gets. */
const MAX_AUTH_BODY = 16 * 1024;
const AGENTS_PATH = "/api/agents";
/** What the web app loads first, and so where a new visitor gets a workspace. */
const SNAPSHOT_PATH = "/api/snapshot";
const MCP_PATH = "/mcp";
/** Where agents' apps look up how to sign in. */
const DISCOVERY_PATH = "/.well-known/";

type App = { readonly auth: Auth; readonly settings: AuthSettings };

// One Better Auth instance per isolate: building it is not free, and it holds no request state. It is shared only once
// it is ready, because a request must not wait for I/O that belongs to another one, which may be cancelled.
const apps = new WeakMap<Env, App>();

const openApp = Effect.fnUntraced(function* (env: Env) {
  const open = apps.get(env);
  if (open) return open;
  const settings = yield* authSettings(env);
  // The workspace object needs these; checked here, so that a missing key is reported instead of breaking the object.
  yield* workspaceSettings(env);
  const auth = yield* Effect.promise(async () => {
    if (env.D1_MIGRATIONS === "apply") await applyMigrations(env.DB);
    const created = createAuth(settings, env.DB, (workspaceId, sessionId) =>
      env.WORKSPACE.getByName(workspaceId).closeSockets(sessionId),
    );
    await created.$context;
    return created;
  });
  const app = { auth, settings };
  apps.set(env, app);
  return app;
});

/** The agents the signed-in user has connected: `GET /api/agents`, `DELETE /api/agents/:id`. */
const handleAgents = Effect.fnUntraced(function* (request: Request, auth: Auth, path: string) {
  const session = yield* Effect.promise(() =>
    auth.api.getSession({ headers: request.headers, query: { disableRefresh: true } }),
  );
  if (!session) return apiError("unauthorized", "Sign in to connect agents");
  const id = path.slice(AGENTS_PATH.length + 1);
  if (request.method === "GET" && id === "")
    return Response.json({
      agents: yield* Effect.promise(() => listAgents(auth, session.user.id)),
    } satisfies typeof ConnectedAgentsResponse.Type);
  if (request.method === "DELETE" && id !== "")
    return (yield* Effect.promise(() => disconnectAgent(auth, session.user.id, id)))
      ? new Response(null, { status: 204 })
      : apiError("not_found", "No such agent");
  return apiError("not_found", "No such endpoint");
});

/** Sends the request to the workspace object of whoever is asking. */
const handleApi = Effect.fnUntraced(function* (request: Request, env: Env) {
  const { auth, settings } = yield* openApp(env);
  const { pathname } = new URL(request.url);
  const file = agentFile(request, settings.appUrl);
  if (file) return file;
  if (
    pathname === AUTH_PATH ||
    pathname.startsWith(`${AUTH_PATH}/`) ||
    pathname.startsWith(DISCOVERY_PATH)
  )
    return yield* Effect.promise(async () => {
      const bounded = await withBodyUpTo(MAX_AUTH_BODY, request);
      if (!bounded) return apiError("bad_request", "The request is too large");
      if (pathname === REGISTER_PATH) await deleteUnusedClients(env.DB, Date.now());
      return auth.handler(bounded);
    });

  const upgrade =
    pathname === WS_PATH && request.headers.get("Upgrade")?.toLowerCase() === "websocket";
  const changes = upgrade || !SAFE_METHODS.has(request.method);
  if (changes && !originAllowed(request, [settings.appUrl, ...settings.extraOrigins]))
    return apiError("forbidden_origin", "Cross-origin requests are not allowed");
  const visitor = yield* Effect.promise(() => visitorOf(request, settings.cookieSecret));
  if (pathname === MCP_PATH)
    return yield* Effect.promise(() =>
      handleMcp(request, auth, settings.appUrl, env.WORKSPACE, visitor),
    );
  if (pathname === AGENTS_PATH || pathname.startsWith(`${AGENTS_PATH}/`))
    return yield* handleAgents(request, auth, pathname);
  if (pathname === WS_PATH && !upgrade)
    return apiError("bad_request", "Expected a WebSocket upgrade");

  const identity = yield* Effect.promise(() =>
    resolveIdentity(request, settings.cookieSecret, accountsFor(auth), {
      mint: request.method === "GET" && pathname === SNAPSHOT_PATH,
      // A connection lasts as long as its session, so that must not have ended already.
      fresh: upgrade,
      secure: settings.appUrl.startsWith("https:"),
    }),
  );
  if (!identity)
    return apiError("unauthorized", "Load /api/snapshot first to get a workspace cookie");

  const meant = request.headers.get(WORKSPACE_HEADER);
  if (meant !== null && meant !== identity.workspaceId)
    return apiError("unauthorized", "This browser now uses another workspace. Reload the page.");

  if (
    identity.isNew &&
    !(yield* Effect.promise(() => mayOpenWorkspace(request, env.DB, Date.now())))
  )
    return apiError(
      "rate_limited",
      "Many new workspaces were opened from your network. Try again in an hour, or sign in.",
    );

  const workspace = env.WORKSPACE.getByName(identity.workspaceId);
  const response = yield* Effect.promise(() =>
    workspace.fetch(countFor(visitor, upgrade ? admit(request, identity.session) : request)),
  );
  if (!identity.setCookie) return response;
  const withCookie = new Response(response.body, response);
  withCookie.headers.append("Set-Cookie", identity.setCookie);
  return withCookie;
});

const answer = (request: Request, env: Env) =>
  handleApi(request, env).pipe(
    Effect.catchTag("ConfigError", (error) =>
      Effect.succeed(apiError("internal", `Not configured: ${error.message}`)),
    ),
    Effect.catchDefect((defect) =>
      Effect.as(
        Effect.logError("The request failed", defect),
        apiError("internal", "Something went wrong on the server. Try again."),
      ),
    ),
    Effect.map((response) => withSecurityHeaders(response, env.BETTER_AUTH_URL)),
  );

export default {
  fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/health") return Response.json({ ok: true, protocol: PROTOCOL_VERSION });
    if (
      pathname === "/api" ||
      pathname.startsWith("/api/") ||
      pathname === MCP_PATH ||
      isAgentFile(pathname) ||
      pathname.startsWith(DISCOVERY_PATH)
    )
      return Effect.runPromise(answer(request, env));
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
