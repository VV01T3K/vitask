import { PROTOCOL_VERSION, WS_PATH } from "@vitask/protocol";
import * as Effect from "effect/Effect";

import { accountsFor, createAuth, type Auth, type AuthSettings } from "./auth.ts";
import { applyMigrations } from "./d1-migrations.ts";
import { authSettings, coaching, type Env } from "./env.ts";
import { apiError, originAllowed } from "./http.ts";
import { resolveIdentity } from "./identity.ts";

export { WorkspaceObject } from "./workspace-object.ts";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const AUTH_PATH = "/api/auth";

type App = { readonly auth: Auth; readonly settings: AuthSettings };

// One Better Auth instance per isolate: building it is not free, and it holds no request state. It is shared only once
// it is ready, because a request must not wait for I/O that belongs to another one, which may be cancelled.
const apps = new WeakMap<Env, App>();

const openApp = Effect.fnUntraced(function* (env: Env) {
  const open = apps.get(env);
  if (open) return open;
  const settings = yield* authSettings(env);
  // The workspace object needs these; checked here, so that a missing key is reported instead of breaking the object.
  yield* coaching(env);
  const auth = yield* Effect.promise(async () => {
    if (env.D1_MIGRATIONS === "apply") await applyMigrations(env.DB);
    const created = createAuth(settings, env.DB);
    await created.$context;
    return created;
  });
  const app = { auth, settings };
  apps.set(env, app);
  return app;
});

/** Sends the request to the workspace object of whoever is asking. */
const handleApi = Effect.fnUntraced(function* (request: Request, env: Env) {
  const { auth, settings } = yield* openApp(env);
  const { pathname } = new URL(request.url);
  if (pathname === AUTH_PATH || pathname.startsWith(`${AUTH_PATH}/`))
    return yield* Effect.promise(() => auth.handler(request));

  const upgrade =
    pathname === WS_PATH && request.headers.get("Upgrade")?.toLowerCase() === "websocket";
  const changes = upgrade || !SAFE_METHODS.has(request.method);
  if (changes && !originAllowed(request, [settings.appUrl, ...settings.extraOrigins]))
    return apiError("forbidden_origin", "Cross-origin requests are not allowed");
  if (pathname === WS_PATH && !upgrade)
    return apiError("bad_request", "Expected a WebSocket upgrade");

  const identity = yield* Effect.promise(() =>
    resolveIdentity(request, settings.cookieSecret, accountsFor(auth), {
      mint: !upgrade,
      secure: settings.appUrl.startsWith("https:"),
    }),
  );
  if (!identity)
    return apiError("unauthorized", "Load /api/snapshot first to get a workspace cookie");

  const workspace = env.WORKSPACE.getByName(identity.workspaceId);
  const response = yield* Effect.promise(() => workspace.fetch(request));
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
        apiError("internal", "Something went wrong."),
      ),
    ),
  );

export default {
  fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/health") return Response.json({ ok: true, protocol: PROTOCOL_VERSION });
    if (pathname === "/api" || pathname.startsWith("/api/"))
      return Effect.runPromise(answer(request, env));
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
