export type CoachConfig = {
  /** pi-ai provider id, for example `groq`. */
  readonly provider: string;
  readonly model: string;
  /** Input plus output tokens per workspace per UTC day; past it the coach's texts are canned. */
  readonly dailyTokenBudget: number;
  /** A session ends by itself after this long, so care timers never run unattended forever. */
  readonly maxSessionMs: number;
  /** Shortest care-timer interval the workspace accepts. */
  readonly minTimerIntervalSeconds: number;
  /** Upper bound for one model request (hype, nudge, wrap-up). */
  readonly oneShotTimeoutMs: number;
};

export const DEFAULT_CONFIG: CoachConfig = {
  provider: "groq",
  model: "openai/gpt-oss-120b",
  dailyTokenBudget: 200_000,
  maxSessionMs: 4 * 60 * 60_000,
  minTimerIntervalSeconds: 60,
  oneShotTimeoutMs: 20_000,
};
