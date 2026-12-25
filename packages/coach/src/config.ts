import * as Context from "effect/Context";

export type CoachSettings = {
  /** Input plus output tokens per workspace per UTC day; past it the coach's texts are canned. */
  readonly dailyTokenBudget: number;
  /** A session ends by itself after this long, so care timers never run unattended forever. */
  readonly maxSessionMs: number;
  /** Shortest care-timer interval the workspace accepts. */
  readonly minTimerIntervalSeconds: number;
  /** Upper bound for one model request. */
  readonly modelTimeoutMs: number;
};

export const DEFAULT_SETTINGS: CoachSettings = {
  dailyTokenBudget: 200_000,
  maxSessionMs: 4 * 60 * 60_000,
  minTimerIntervalSeconds: 60,
  modelTimeoutMs: 20_000,
};

/** The coach's limits; a host that provides nothing gets the defaults. */
export const Settings = Context.Reference<CoachSettings>("@vitask/coach/Settings", {
  defaultValue: () => DEFAULT_SETTINGS,
});
