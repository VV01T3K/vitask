import { compatible, DEFAULT_MODEL, DEFAULT_SETTINGS, groq, remoteDecider } from "@vitask/coach";
import { STRICT } from "@vitask/protocol";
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
  /** The models that write the coach's texts, in the order they are tried (`AiProviders`). Replaces the Groq ones. */
  readonly AI_PROVIDERS?: string;
  /** The decision model behind the coach's suggestions (`DecisionProvider`); without it there are none. */
  readonly AI_DECIDER?: string;
  readonly GROQ_API_KEY?: string;
  /** Another address for Groq's API, for a stand-in server in tests. */
  readonly GROQ_BASE_URL?: string;
  readonly COACH_MODEL?: string;
  readonly DAILY_TOKEN_BUDGET?: string;
  readonly SHARED_DAILY_TOKEN_BUDGET?: string;
  readonly MAX_SESSION_MINUTES?: string;
  readonly MIN_TIMER_INTERVAL_SECONDS?: string;
  readonly ANONYMOUS_WORKSPACE_DAYS?: string;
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

const Price = Schema.Struct({ input: Schema.Finite, output: Schema.Finite });

/** The value of AI_PROVIDERS, as JSON; the fields are those of `Provider` in packages/coach/src/model.ts. */
const AiProviders = Schema.fromJsonString(
  Schema.NonEmptyArray(
    Schema.Struct({
      name: Schema.NonEmptyString,
      url: Schema.NonEmptyString,
      key: Schema.NonEmptyString,
      model: Schema.NonEmptyString,
      options: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
      price: Schema.optionalKey(Price),
    }),
  ),
);

const Groq = Config.all({
  key: secret("GROQ_API_KEY").pipe(
    Config.orElse(() =>
      Config.fail(new ConfigProvider.SourceError({ message: "Set AI_PROVIDERS or GROQ_API_KEY" })),
    ),
  ),
  model: Config.String("COACH_MODEL").pipe(Config.withDefault(DEFAULT_MODEL)),
  url: Config.String("GROQ_BASE_URL").pipe(Config.withDefault("")),
}).pipe(Config.map((options) => [groq(options)]));

/** The list in AI_PROVIDERS, or just Groq. */
const Models = Config.String("AI_PROVIDERS").pipe(
  Config.withDefault(""),
  Config.flatMap((json) => {
    if (json === "") return Groq;
    const providers = Schema.decodeUnknownOption(AiProviders, STRICT)(json);
    if (providers._tag === "Some") return Config.succeed(providers.value.map(compatible));
    // Without details: they could quote a key, and visitors see this message.
    const message =
      "AI_PROVIDERS is not a JSON list of { name, url, key, model, options?, price? }";
    return Config.fail(new ConfigProvider.SourceError({ message }));
  }),
);

/** The value of AI_DECIDER, as JSON; the fields are those of `DecisionProvider` in packages/coach/src/decider.ts. */
const AiDecider = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.NonEmptyString,
    url: Schema.NonEmptyString,
    key: Schema.NonEmptyString,
    model: Schema.NonEmptyString,
    price: Schema.optionalKey(Schema.Finite),
  }),
);

const Decider = Config.String("AI_DECIDER").pipe(
  Config.withDefault(""),
  Config.flatMap((json) => {
    if (json === "") return Config.succeed(null);
    const provider = Schema.decodeUnknownOption(AiDecider, STRICT)(json);
    if (provider._tag === "Some") return Config.succeed(remoteDecider(provider.value));
    const message = "AI_DECIDER is not a JSON object { name, url, key, model, price? }";
    return Config.fail(new ConfigProvider.SourceError({ message }));
  }),
);

/** How long a workspace without an account lasts after it was last used. */
const Lifetime = Config.schema(
  Schema.FiniteFromString.check(Schema.isGreaterThan(0)),
  "ANONYMOUS_WORKSPACE_DAYS",
).pipe(
  Config.withDefault(90),
  Config.map((days) => days * 24 * 60 * 60_000),
);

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
  models: Models,
  decider: Decider,
  lifetimeMs: Lifetime,
});

/** What a workspace needs to know: the coach's limits and models, and how long it lasts without an account. */
export const workspaceSettings = (env: Env) =>
  read(env, Coaching).pipe(
    Effect.map(({ settings, sharedDailyTokens, models, decider, lifetimeMs }) => ({
      settings,
      shared: sharedBudget(env.DB, sharedDailyTokens),
      models,
      decider,
      lifetimeMs,
    })),
  );
