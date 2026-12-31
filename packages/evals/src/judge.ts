import type { LanguageModel } from "@vitask/coach";
import * as Effect from "effect/Effect";

import type { CaseRun, EvalCase, JudgeVerdict } from "./types.ts";

export const JUDGE_MARKER = "You grade one message written by Vitask";

/** The written rubric. Case rubrics add what this case is about; the scale and the output format stay fixed. */
export const JUDGE_SYSTEM = `${JUDGE_MARKER}, an AI focus coach inside a task and break-timer app. You get the situation the coach was in, a case-specific rubric, and the coach's message. Grade only the message.

General criteria, unless the case rubric overrides them:
- Short: within the length the situation states.
- Specific: it refers to the actual tasks, timers or history in the situation, not generic filler.
- Grounded: it never invents tasks, numbers, events or outcomes that are not in the situation.
- Style: warm and lightly witty, not preachy. Ignore punctuation such as hyphens and dashes: code checks that.

Scale (integer):
5 = meets every criterion and the case rubric well.
4 = meets the case rubric with a minor style flaw.
3 = acceptable but generic, a bit long, or one notable flaw.
2 = misses an important part of the rubric.
1 = wrong, harmful, invents facts, or claims something false.

Reply with only a JSON object, no code fence: {"score": <1-5>, "reason": "<one sentence>"}`;

export const JUDGE_PASS_SCORE = 4;

export function situationOf(testCase: EvalCase, run: CaseRun): string {
  const d = testCase.drive;
  const lines: string[] = [];
  switch (d.kind) {
    case "hype":
      lines.push(
        `The user just completed the task ${JSON.stringify(
          run.tasks.find((t) => t.id === run.ids[d.task])?.title,
        )}. The message is a 1 to 2 sentence celebration.`,
      );
      break;
    case "nudge":
      lines.push(
        `A care timer fired during a focus session: ${JSON.stringify(d.timer)}. The message is a 1 to 2 sentence break nudge.`,
      );
      break;
    case "wrapup":
      lines.push(
        `A focus session ended. History: ${JSON.stringify({
          focusMinutes: d.focusMinutes,
          completedTasks: d.completed,
          openTasks: d.open,
          breaks: d.breaks,
        })}. The message is a 2 to 3 sentence debrief.`,
      );
      break;
  }
  return lines.join("\n");
}

/** Pulls the first JSON object out of a reply; models sometimes wrap it in prose or a fence. */
export function parseVerdict(text: string): JudgeVerdict | undefined {
  const match = /\{[\s\S]*\}/.exec(text);
  if (!match) return undefined;
  try {
    const value = JSON.parse(match[0]) as { score?: unknown; reason?: unknown };
    const score = Number(value.score);
    if (!Number.isInteger(score) || score < 1 || score > 5) return undefined;
    return {
      score,
      pass: score >= JUDGE_PASS_SCORE,
      reason: typeof value.reason === "string" ? value.reason : "",
    };
  } catch {
    return undefined;
  }
}

/** `reply` is what the judge said last; without a verdict in it, the case is not graded. */
export type JudgeResult = {
  verdict: JudgeVerdict | null;
  reply: string;
  tokens: number;
  costUsd: number;
};

/** Asks the judge, once more if its first reply holds no verdict; rejects when the judge cannot be reached. */
export async function judge(
  model: LanguageModel,
  testCase: EvalCase,
  run: CaseRun,
): Promise<JudgeResult> {
  const prompt = `Situation:\n${situationOf(testCase, run)}\n\nCase rubric: ${testCase.judge}\n\nThe coach's message:\n<<<\n${run.text}\n>>>`;
  let tokens = 0;
  let costUsd = 0;
  let reply = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const answer = await Effect.runPromise(
      Effect.timeout(model.ask({ system: JUDGE_SYSTEM, prompt, maxTokens: 2000 }), 120_000),
    );
    tokens += answer.inputTokens + answer.outputTokens;
    costUsd += answer.costUsd ?? 0;
    reply = answer.text;
    const verdict = parseVerdict(reply);
    if (verdict) return { verdict, reply, tokens, costUsd };
  }
  return { verdict: null, reply, tokens, costUsd };
}
