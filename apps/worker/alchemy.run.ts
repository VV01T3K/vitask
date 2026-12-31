// The one description of the app's infrastructure, for `alchemy dev` (local, no account) and `alchemy deploy`
// (Cloudflare). Alchemy is only used here: src/ is a plain Worker, so workerd alone can run it too (deploy/).
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import type { WorkspaceObject } from "./src/workspace-object.ts";

const optional = (name: string) => Config.String(name).pipe(Config.withDefault(""));
const optionalSecret = (name: string) =>
  Config.Redacted(name).pipe(Config.withDefault(Redacted.make("")));

/** Where users open the app. Passkeys are bound to its hostname, so a deployment has to choose it. */
const appUrl = Effect.gen(function* () {
  const { dev } = yield* Alchemy.AlchemyContext;
  if (dev)
    return yield* Config.URL("BETTER_AUTH_URL").pipe(
      Config.withDefault(new URL("http://localhost:5173")),
    );
  const url = yield* Config.URL("BETTER_AUTH_URL");
  if (url.protocol !== "https:")
    return yield* Effect.die(
      new Error("BETTER_AUTH_URL must be the app's public https:// address"),
    );
  return url;
});

export default Alchemy.Stack(
  "Vitask",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const url = yield* appUrl;
    const accounts = yield* Cloudflare.D1.Database("Accounts", { migrations: "./migrations" });
    // Made once, on the first run, and then kept in Alchemy's state.
    const cookieSecret = yield* Alchemy.makeRandom("CookieSecret");
    const authSecret = yield* Alchemy.makeRandom("AuthSecret");
    const worker = yield* Cloudflare.Worker("Worker", {
      main: "./src/index.ts",
      compatibility: { date: "2026-11-01", flags: ["nodejs_compat"] },
      assets: {
        directory: "./public",
        notFoundHandling: "single-page-application",
        runWorkerFirst: ["/api/*", "/mcp", "/mcp/*", "/.well-known/*", "/auth.md", "/llms.txt"],
      },
      // An address on workers.dev belongs to Cloudflare; any other has to be a zone in the account.
      ...(url.protocol === "https:" && !url.hostname.endsWith(".workers.dev")
        ? { domain: url.hostname }
        : {}),
      dev: {
        host: "127.0.0.1",
        port: yield* Config.Int("PORT").pipe(Config.withDefault(8790)),
        strictPort: true,
      },
      env: {
        WORKSPACE: Cloudflare.DurableObject<WorkspaceObject>("Workspace", {
          className: "WorkspaceObject",
        }),
        DB: accounts,
        BETTER_AUTH_URL: url.origin,
        BETTER_AUTH_SECRET: authSecret,
        COOKIE_SECRET: cookieSecret,
        AI_PROVIDERS: optionalSecret("AI_PROVIDERS"),
        AI_DECIDER: optionalSecret("AI_DECIDER"),
        GROQ_API_KEY: optionalSecret("GROQ_API_KEY"),
        GROQ_BASE_URL: optional("GROQ_BASE_URL"),
        TURNSTILE_SITE_KEY: optional("TURNSTILE_SITE_KEY"),
        TURNSTILE_SECRET_KEY: optionalSecret("TURNSTILE_SECRET_KEY"),
        COACH_MODEL: optional("COACH_MODEL"),
        DAILY_TOKEN_BUDGET: optional("DAILY_TOKEN_BUDGET"),
        SHARED_DAILY_TOKEN_BUDGET: optional("SHARED_DAILY_TOKEN_BUDGET"),
        ADDRESS_DAILY_TOKEN_BUDGET: optional("ADDRESS_DAILY_TOKEN_BUDGET"),
        MAX_SESSION_MINUTES: optional("MAX_SESSION_MINUTES"),
        MIN_TIMER_INTERVAL_SECONDS: optional("MIN_TIMER_INTERVAL_SECONDS"),
        ANONYMOUS_WORKSPACE_DAYS: optional("ANONYMOUS_WORKSPACE_DAYS"),
        ALLOWED_ORIGINS: optional("ALLOWED_ORIGINS"),
      },
    });
    return { url: worker.url };
  }),
);
