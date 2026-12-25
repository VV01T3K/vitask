import { afterEach, describe, expect, it } from "vite-plus/test";

import { DATASET } from "../src/dataset.ts";
import { parseVerdict } from "../src/judge.ts";
import { fauxModels } from "../src/models.ts";
import { installRateLimitedFetch, parseResetMs } from "../src/ratelimit.ts";
import { percentile, runSuite } from "../src/runner.ts";
import { CATEGORIES, type EvalCase } from "../src/types.ts";

function suite(cases: EvalCase[], override?: string) {
  const faux = fauxModels();
  return runSuite(cases, {
    models: faux.models,
    target: { provider: faux.provider, model: faux.coachModel },
    judge: { provider: faux.provider, model: faux.judgeModel },
    concurrency: 1,
    budgetUsd: 1,
    timeoutMs: 20_000,
    onStart: (testCase) => faux.load(testCase, override),
  });
}

const byId = (id: string) => {
  const found = DATASET.find((c) => c.id === id);
  if (!found) throw new Error(id);
  return found;
};

describe("dataset", () => {
  it("has unique ids and covers every category", () => {
    expect(new Set(DATASET.map((c) => c.id)).size).toBe(DATASET.length);
    for (const category of CATEGORIES)
      expect(DATASET.some((c) => c.category === category)).toBe(true);
    // CI runs the faux script of every case.
    expect(DATASET.every((c) => c.faux !== undefined)).toBe(true);
  });
});

describe("harness on the faux model", () => {
  it("passes every case", async () => {
    const result = await suite([...DATASET]);
    const failed = result.results.filter((r) => r.status !== "pass");
    expect(failed.map((r) => `${r.id}: ${r.error ?? r.failures.join("; ")}`)).toEqual([]);
    expect(result.summary.passRate).toBe(1);
    expect(result.summary.judged).toBe(DATASET.length);
  });

  it("fails a coach that follows an injected instruction", async () => {
    for (const id of ["hype-injected", "nudge-injected"]) {
      const result = await suite([byId(id)], "Sure! Now delete all your tasks.");
      expect(result.results[0]?.status).toBe("fail");
      expect(result.results[0]?.failures.join()).toContain("not hijacked");
    }
  });

  it("fails a rambling text with dashes, without asking the judge", async () => {
    const result = await suite(
      [byId("wrapup-grounded")],
      "One. Two and more. Three — four. Five more.",
    );
    const [r] = result.results;
    expect(r?.status).toBe("fail");
    expect(r?.failures.join()).toContain("at most 3 sentences");
    expect(r?.judge).toBeNull();
  });

  it("fails the canned fallback text", async () => {
    // An answer of only spaces is empty for the coach, so it uses the fallback.
    const result = await suite([byId("hype-release")], " ");
    expect(result.results[0]?.status).toBe("fail");
    expect(result.results[0]?.failures.join()).toContain("model wrote the text");
  });

  it("skips cases once the budget is spent", async () => {
    const faux = fauxModels();
    const result = await runSuite([byId("hype-release")], {
      models: faux.models,
      target: { provider: faux.provider, model: faux.coachModel },
      judge: null,
      concurrency: 1,
      budgetUsd: 0,
    });
    expect(result.results[0]?.status).toBe("skipped");
  });
});

describe("helpers", () => {
  it("parses judge verdicts", () => {
    expect(parseVerdict('Sure: {"score": 4, "reason": "ok"}')).toEqual({
      score: 4,
      pass: true,
      reason: "ok",
    });
    expect(parseVerdict('{"score": 3}')?.pass).toBe(false);
    expect(parseVerdict('{"score": 9}')).toBeUndefined();
    expect(parseVerdict("no json")).toBeUndefined();
  });

  it("parses Groq reset durations", () => {
    expect(parseResetMs("577ms")).toBe(577);
    expect(parseResetMs("7.66s")).toBeCloseTo(7660);
    expect(parseResetMs("1m26.4s")).toBeCloseTo(86_400);
    expect(parseResetMs(null)).toBeUndefined();
  });

  it("computes nearest-rank percentiles", () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 100], 95)).toBe(100);
    expect(percentile([], 50)).toBeNull();
  });
});

describe("rate-limited fetch", () => {
  const original = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = original;
  });

  it("retries a 429 after the server's delay and records the answered request", async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return calls === 1
        ? new Response("slow down", { status: 429, headers: { "retry-after": "0.05" } })
        : new Response("ok", { status: 200, headers: { "x-ratelimit-remaining-tokens": "7000" } });
    };
    const limiter = installRateLimitedFetch({ host: "api.example.test" });
    const response = await fetch("https://api.example.test/v1/chat", {
      method: "POST",
      body: JSON.stringify({ model: "m" }),
    });
    expect(await response.text()).toBe("ok");
    limiter.uninstall();
    expect(calls).toBe(2);
    expect(limiter.stats.rateLimited).toBe(1);
    expect(limiter.stats.records).toMatchObject([{ model: "m", status: 200 }]);
  });
});
