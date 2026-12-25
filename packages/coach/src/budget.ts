import type { BudgetStatus } from "@vitask/protocol";

import type { CoachConfig } from "./config.ts";
import type { WorkspaceStore } from "./store.ts";

const DAY_MS = 24 * 60 * 60_000;

/** Start of the UTC day containing `now`; budgets reset there. */
export function dayStart(now: number): number {
  return now - (now % DAY_MS);
}

export async function budgetStatus(
  store: WorkspaceStore,
  config: CoachConfig,
  now: number,
): Promise<BudgetStatus> {
  return {
    dailyTokenLimit: config.dailyTokenBudget,
    tokensUsedToday: await store.tokensSince(dayStart(now)),
  };
}

export async function budgetExhausted(
  store: WorkspaceStore,
  config: CoachConfig,
  now: number,
): Promise<boolean> {
  return (await store.tokensSince(dayStart(now))) >= config.dailyTokenBudget;
}
