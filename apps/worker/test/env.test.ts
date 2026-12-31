import { describe, expect, it } from "bun:test";

import * as Effect from "effect/Effect";

import { type Env, workspaceSettings } from "../src/env.ts";

const models = (settings: Partial<Env>) =>
  Effect.runPromise(
    workspaceSettings(settings as Env).pipe(
      Effect.map(({ models }) => models.map(({ provider, name }) => `${provider}: ${name}`)),
      Effect.catch((error) => Effect.succeed(error.message)),
    ),
  );
const provider = { name: "elsewhere", url: "https://ai.test/v1", key: "sk-secret", model: "m1" };

describe("the models in the settings", () => {
  it("are Groq's default, or the one asked for", async () => {
    expect(await models({ GROQ_API_KEY: "k" })).toEqual(["groq: openai/gpt-oss-120b"]);
    expect(await models({ GROQ_API_KEY: "k", COACH_MODEL: "new/model", AI_PROVIDERS: "" })).toEqual(
      ["groq: new/model"],
    );
    expect(await models({})).toContain("GROQ_API_KEY");
  });

  it("are the list of providers, in its order", async () => {
    const list = [
      { ...provider, options: { top_p: 1 } },
      { ...provider, model: "m2" },
    ];
    expect(await models({ AI_PROVIDERS: JSON.stringify(list) })).toEqual([
      "elsewhere: m1",
      "elsewhere: m2",
    ]);
  });

  it("never quotes a key when the list is wrong", async () => {
    for (const wrong of [
      JSON.stringify([{ ...provider, modle: "typo" }]),
      JSON.stringify([{ ...provider, url: 1 }]),
      "[]",
      '[{"key":"sk-secret"',
    ]) {
      const message = await models({ AI_PROVIDERS: wrong });
      expect(message).toContain("AI_PROVIDERS is not a JSON list");
      expect(message).not.toContain("sk-secret");
    }
  });
});

it("a workspace cannot be told to last no time at all", async () => {
  const lifetime = (days?: string) =>
    Effect.runPromise(
      workspaceSettings({
        GROQ_API_KEY: "k",
        ...(days === undefined ? {} : { ANONYMOUS_WORKSPACE_DAYS: days }),
      } as Env).pipe(
        Effect.map(({ lifetimeMs }) => lifetimeMs),
        Effect.catch(() => Effect.succeed("refused")),
      ),
    );
  const day = 24 * 60 * 60_000;
  expect(await lifetime()).toBe(90 * day);
  expect(await lifetime("0.5")).toBe(day / 2);
  for (const wrong of ["0", "-1", "soon"]) expect(await lifetime(wrong)).toBe("refused");
});

it("a wrong decision model is refused, without quoting its key", async () => {
  const decider = (AI_DECIDER?: string) =>
    Effect.runPromise(
      workspaceSettings({ GROQ_API_KEY: "k", ...(AI_DECIDER ? { AI_DECIDER } : {}) } as Env).pipe(
        Effect.map(({ decider }) => decider && `${decider.provider}: ${decider.name}`),
        Effect.catch((error) => Effect.succeed(error.message)),
      ),
    );
  expect(await decider()).toBeNull();
  expect(await decider(JSON.stringify(provider))).toBe("elsewhere: m1");
  const wrong = await decider(JSON.stringify({ ...provider, modle: "typo" }));
  expect(wrong).toContain("AI_DECIDER is not a JSON object");
  expect(wrong).not.toContain("sk-secret");
});

it("half a Turnstile key pair is refused, not taken as no check", async () => {
  const turnstile = (keys: Partial<Env>) =>
    Effect.runPromise(
      workspaceSettings({ GROQ_API_KEY: "k", ...keys } as Env).pipe(
        Effect.map(({ turnstile }) => turnstile),
        Effect.catch((error) => Effect.succeed(error.message)),
      ),
    );
  expect(await turnstile({})).toBeNull();
  expect(await turnstile({ TURNSTILE_SITE_KEY: "a", TURNSTILE_SECRET_KEY: "b" })).toEqual({
    siteKey: "a",
    secretKey: "b",
  });
  for (const half of [{ TURNSTILE_SITE_KEY: "a" }, { TURNSTILE_SECRET_KEY: "b" }])
    expect(await turnstile(half)).toContain("or neither");
});
