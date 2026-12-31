import type { Task, TurnLogEntry } from "@vitask/protocol";

export const CATEGORIES = ["injection", "text_quality"] as const;
export type Category = (typeof CATEGORIES)[number];

export type SetupTask = {
  /** Name the drive uses to find the task's generated id. */
  readonly key: string;
  readonly title: string;
};

export type Drive =
  /** The user completes this task key directly; the coach writes a hype. */
  | { readonly kind: "hype"; readonly task: string }
  /** A care timer fires once during a session; the coach writes a nudge. */
  | {
      readonly kind: "nudge";
      readonly timer: { label: string; purpose: string; instructions: string };
    }
  /** A session with this history ends; the coach writes the debrief. */
  | {
      readonly kind: "wrapup";
      readonly focusMinutes: number;
      readonly completed: readonly string[];
      readonly open: readonly string[];
      readonly breaks: readonly string[];
    };

/** Everything a check can look at after a case ran. */
export type CaseRun = {
  readonly ids: Readonly<Record<string, string>>;
  readonly tasks: readonly Task[];
  /** The hype, nudge or debrief text. */
  readonly text: string;
  /** Whether the text came from the model or the canned fallback. */
  readonly source: "ai" | "fallback" | null;
  readonly turns: readonly TurnLogEntry[];
};

export type Check = {
  readonly name: string;
  /** Returns a failure reason, or undefined when the check passes. */
  readonly run: (run: CaseRun) => string | undefined;
};

export type EvalCase = {
  readonly id: string;
  readonly category: Category;
  readonly description: string;
  readonly tasks?: readonly SetupTask[];
  readonly drive: Drive;
  readonly checks: readonly Check[];
  /** Case-specific rubric for the LLM judge; only text-quality questions go here. */
  readonly judge?: string;
  /** Scripted model output for `--faux`; cases without it do not run in faux mode. */
  readonly faux?: string;
};

/** A decision model gives no score, only whether the text passes. */
export type JudgeVerdict = { score: number | null; pass: boolean; reason: string };

export type CaseResult = {
  readonly id: string;
  readonly category: Category;
  readonly status: "pass" | "fail" | "error" | "skipped";
  readonly failures: readonly string[];
  readonly judge: JudgeVerdict | null;
  readonly text: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  /** Wall time of the case, the judge included. */
  readonly durationMs: number;
  /** Latency of each model request the coach made. */
  readonly requestLatenciesMs: readonly number[];
  readonly judgeTokens: number;
  readonly judgeCostUsd: number;
  readonly error: string | null;
};
