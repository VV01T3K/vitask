import { DEFAULT_SETTINGS, groq, GROQ_MODELS } from "@vitask/coach";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type { AuthSettings } from "./auth.ts";
import { sharedBudget } from "./usage.ts";
import type { WorkspaceObject } from "./workspace-object.ts";

/** What the host binds: alchemy.run.ts on Cloudflare and in development, deploy/wrangler.jsonc in the container. */
export interface Env {
  readonly WORKSPACE: DurableObjectNamespace<WorkspaceObject>;
  /** The built web app. */
  readonly ASSETS: Fetcher;
  /** Accounts, sessions, passkeys and auth rate limits (Better Auth). Workspace data stays in WORKSPACE. */
  readonly DB: D1Database;
  /** The app's public URL (origin), e.g. https://vitask.example.com. Passkeys are bound to its hostname. */
  readonly BETTER_AUTH_URL: string;
  readonly BETTER_AUTH_SECRET: string;
  readonly COOKIE_SECRET: string;
  readonly GROQ_API_KEY: string;
  /** Another address for Groq's API, for a stand-in server in tests. */
  readonly GROQ_BASE_URL?: string;
  readonly COACH_MODEL?: string;
  readonly DAILY_TOKEN_BUDGET?: string;
  readonly SHARED_DAILY_TOKEN_BUDGET?: string;
  readonly MAX_SESSION_MINUTES?: string;
  readonly MIN_TIMER_INTERVAL_SECONDS?: string;
  /** Comma-separated extra origins allowed to call the API, for a UI dev server on another port. */
  readonly ALLOWED_ORIGINS?: string;
  /** "apply": the Worker applies migrations/ to DB itself, because workerd alone does not (src/d1-migrations.ts). */
  readonly D1_MIGRATIONS?: string;
}

/** Reads a config from the bindings; an empty variable counts as not set. */
const read = <A>(env: Env, config: Config.Config<A>) =>
  config.parse(
    ConfigProvider.fromEnvRecord(
      Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => {
          return typeof entry[1] === "string" && entry[1] !== "";
        }),
      ),
    ),
  );

const secret = (name: string) => Config.map(Config.Redacted(name), Redacted.value);
const count = (name: string, fallback: number) =>
  Config.Int(name).pipe(
    Config.withDefault(fallback),
    Config.map((value) => Math.max(0, value)),
  );

const Origins = Config.String("ALLOWED_ORIGINS").pipe(
  Config.withDefault(""),
  Config.map((list) =>
    list
      .split(",")
      .map((origin) => origin.trim())
      .filter((origin) => origin !== ""),
  ),
);

const Auth: Config.Config<AuthSettings> = Config.all({
  appUrl: Config.URL("BETTER_AUTH_URL").pipe(Config.map((url) => url.origin)),
  secret: secret("BETTER_AUTH_SECRET"),
  cookieSecret: secret("COOKIE_SECRET"),
  extraOrigins: Origins,
});

export const authSettings = (env: Env) => read(env, Auth);

const Coaching = Config.all({
  settings: Config.all({
    dailyTokenBudget: count("DAILY_TOKEN_BUDGET", DEFAULT_SETTINGS.dailyTokenBudget),
    maxSessionMs: count("MAX_SESSION_MINUTES", DEFAULT_SETTINGS.maxSessionMs / 60_000).pipe(
      Config.map((minutes) => minutes * 60_000),
    ),
    minTimerIntervalSeconds: count(
      "MIN_TIMER_INTERVAL_SECONDS",
      DEFAULT_SETTINGS.minTimerIntervalSeconds,
    ),
    modelTimeoutMs: Config.succeed(DEFAULT_SETTINGS.modelTimeoutMs),
  }),
  sharedDailyTokens: count("SHARED_DAILY_TOKEN_BUDGET", 200_000),
  model: Config.all({
    model: Config.schema(Schema.Literals(GROQ_MODELS), "COACH_MODEL").pipe(
      Config.withDefault("openai/gpt-oss-120b" as const),
    ),
    apiKey: secret("GROQ_API_KEY"),
    baseUrl: Config.String("GROQ_BASE_URL").pipe(Config.withDefault("")),
  }),
});

/** The coach's limits and its model, as this deployment sets them. */
export const coaching = (env: Env) =>
  read(env, Coaching).pipe(
    Effect.map(({ settings, sharedDailyTokens, model }) => ({
      settings,
      shared: sharedBudget(env.DB, sharedDailyTokens),
      model: groq(model),
    })),
  );
