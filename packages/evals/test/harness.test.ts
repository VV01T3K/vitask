import { afterEach, describe, expect, it } from "bun:test";

import { scriptedDecider } from "@vitask/coach";
import * as Effect from "effect/Effect";

import { DATASET } from "../src/dataset.ts";
import { fauxCoach, fauxJudge, fauxJudgeModel } from "../src/faux.ts";
import { checkJudge, GRADED } from "../src/judge-check.ts";
import { decisionJudge, parseVerdict, textJudge } from "../src/judge.ts";
import { installRateLimitedFetch, parseResetMs } from "../src/ratelimit.ts";
import { percentile, runSuite } from "../src/runner.ts";
import { CATEGORIES, type EvalCase } from "../src/types.ts";

function suite(cases: readonly EvalCase[], override?: string) {
  const [first, ...rest] = cases;
  if (!first) throw new Error("no cases");
  return runSuite([first, ...rest], {
    model: fauxCoach(override),
    judge: fauxJudge,
    concurrency: 4,
    budgetUsd: 1,
    timeoutMs: 20_000,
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
    const result = await suite(DATASET);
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

  it("leaves a case ungraded when the judge gives no verdict, and counts the time it took", async () => {
    const judge = textJudge({
      ...fauxJudgeModel,
      ask: () =>
        Effect.delay(fauxJudgeModel.ask({ system: "", prompt: "", maxTokens: 0 }), 30).pipe(
          Effect.map((answer) => ({ ...answer, text: "I would rather not say." })),
        ),
    });
    const { results, summary } = await runSuite([byId("hype-release")], {
      model: fauxCoach(),
      judge,
      concurrency: 1,
      budgetUsd: 1,
    });
    expect(results[0]).toMatchObject({
      status: "error",
      judge: null,
      error: "judge gave no verdict: I would rather not say.",
    });
    expect(results[0]!.durationMs).toBeGreaterThanOrEqual(60);
    expect(summary).toMatchObject({ errors: 1, failed: 0, judged: 0, meanJudgeScore: null });
  });

  it("skips cases once the budget is spent", async () => {
    const result = await runSuite([byId("hype-release")], {
      model: fauxCoach(),
      judge: null,
      concurrency: 1,
      budgetUsd: 0,
    });
    expect(result.results[0]?.status).toBe("skipped");
  });
});

describe("helpers", () => {
  it("counts where a judge disagrees with the graded messages", async () => {
    const good = GRADED.filter((m) => m.good).length;
    const check = await checkJudge(fauxJudge, 4);
    expect(check).toMatchObject({ caught: 0, passed: good, good, unanswered: 0 });
    expect(check.wrong).toHaveLength(check.bad);
  });

  it("fails a text for each question a decision model answers with no", async () => {
    const judge = decisionJudge(
      scriptedDecider((_state, questions) =>
        Object.fromEntries(
          Object.keys(questions).map((key) => [
            key,
            { type: "noul", noul: key === "grounded" ? 0.1 : 0.9 },
          ]),
        ),
      ),
    );
    const { verdict } = await judge.grade(byId("wrapup-grounded"), "Five hours well spent.");
    expect(verdict).toEqual({
      score: null,
      pass: false,
      reason: "says something the situation does not support (90% sure)",
    });
  });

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
