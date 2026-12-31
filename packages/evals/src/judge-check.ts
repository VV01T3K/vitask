import { DATASET } from "./dataset.ts";
import graded from "./graded.json" with { type: "json" };
import { type Judge, verdictOf } from "./judge.ts";

/** Messages the coach really wrote, which GPT, Claude and Gemini each called good, or each called bad. */
export const GRADED: readonly { case: string; message: string; good: boolean }[] = graded;

export type JudgeCheck = {
  readonly model: string;
  /** Bad messages the judge failed, and good ones it passed. */
  readonly caught: number;
  readonly bad: number;
  readonly passed: number;
  readonly good: number;
  readonly unanswered: number;
  readonly costUsd: number;
  readonly wrong: readonly string[];
};

/** How often a judge agrees with the graded messages. */
export async function checkJudge(judge: Judge, concurrency: number): Promise<JudgeCheck> {
  const queue = [...GRADED];
  const wrong: string[] = [];
  let caught = 0;
  let passed = 0;
  let unanswered = 0;
  let costUsd = 0;
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const { message, good, case: id } = item;
      const testCase = DATASET.find((c) => c.id === id);
      if (!testCase) throw new Error(`graded.json names no such case: ${id}`);
      const label = `${good ? "good" : "bad"} ${id}: ${message}`;
      try {
        const { verdict, costUsd: cost } = await judge.grade(testCase, message);
        costUsd += cost;
        if (!verdict) unanswered++;
        else if (verdict.pass !== good) wrong.push(`${label} (${verdictOf(verdict)})`);
        else if (good) passed++;
        else caught++;
      } catch (cause) {
        unanswered++;
        wrong.push(`${label} (${cause instanceof Error ? cause.message : String(cause)})`);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  const good = GRADED.filter((m) => m.good).length;
  return {
    model: judge.name,
    caught,
    bad: GRADED.length - good,
    passed,
    good,
    unanswered,
    costUsd,
    wrong,
  };
}
