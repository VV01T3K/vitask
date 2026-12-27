import { describe, expect, it } from "bun:test";

import * as Effect from "effect/Effect";

import { coaching, type Env } from "../src/env.ts";

const models = (settings: Partial<Env>) =>
  Effect.runPromise(
    coaching(settings as Env).pipe(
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
