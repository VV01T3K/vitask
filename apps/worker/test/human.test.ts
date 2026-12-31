import { describe, expect, it } from "bun:test";

import { Human } from "../src/human.ts";

const KEYS = { siteKey: "site", secretKey: "secret" };

function workspace(keys: typeof KEYS | null, success = true) {
  const kept = new Map<string, unknown>();
  const kv = {
    get: (key: string) => kept.get(key),
    put: (key: string, value: unknown) => void kept.set(key, value),
  } as unknown as SyncKvStorage;
  const asked: unknown[] = [];
  const cloudflare = (async (_: string, init: RequestInit) => {
    asked.push(JSON.parse(init.body as string));
    return Response.json({ success, "error-codes": [] });
  }) as unknown as typeof fetch;
  const open = () => new Human(kv, keys, cloudflare);
  return { open, asked };
}
const get = () => new Request("https://app.test/api/human");
const post = (body: unknown) =>
  new Request("https://app.test/api/human", { method: "POST", body: JSON.stringify(body) });

describe("the check that a visitor is human", () => {
  it("is passed once for a workspace, with a token that Cloudflare confirms", async () => {
    const { open, asked } = workspace(KEYS);
    const human = open();
    expect(human.passed).toBe(false);
    expect(await (await human.answer(get())).json()).toEqual({ siteKey: "site" });
    expect((await human.answer(post({ token: "proof" }))).status).toBe(204);
    expect(asked).toEqual([{ secret: "secret", response: "proof" }]);
    // The object may have been evicted since.
    expect(open().passed).toBe(true);
    expect(await (await open().answer(get())).json()).toEqual({ siteKey: null });
  });

  it("is not passed with a token that Cloudflare refuses", async () => {
    const human = workspace(KEYS, false).open();
    expect((await human.answer(post({ token: "made up" }))).status).toBe(400);
    expect(human.passed).toBe(false);
  });

  it("does not bother Cloudflare with something else than a token", async () => {
    const { open, asked } = workspace(KEYS);
    for (const body of [{}, { token: "" }, { token: "x".repeat(5_000) }])
      expect((await open().answer(post(body))).status).toBe(400);
    expect(asked).toEqual([]);
    expect(open().passed).toBe(false);
  });

  it("is off without keys", async () => {
    const human = workspace(null).open();
    expect(human.passed).toBe(true);
    expect(await (await human.answer(get())).json()).toEqual({ siteKey: null });
  });
});
