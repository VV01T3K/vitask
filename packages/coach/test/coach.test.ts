import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { CoachRuntime } from "../src/runtime.ts";
import { createTestCoach, waitFor } from "./helpers.ts";

let open: CoachRuntime[] = [];
async function coach(config?: Parameters<typeof createTestCoach>[0]) {
  const test = await createTestCoach(config);
  open.push(test.runtime);
  return test;
}
afterEach(async () => {
  await Promise.all(open.map((runtime) => runtime.close()));
  open = [];
});

describe("budgets and limits", () => {
  it("writes a canned hype once the daily budget is spent", async () => {
    const { runtime, store } = await coach({ dailyTokenBudget: 10 });
    await store.insertTurn({
      id: "turn_seed",
      at: Date.now(),
      trigger: "nudge",
      runId: null,
      provider: "faux",
      model: "coach",
      inputTokens: 20,
      outputTokens: 0,
      cacheReadTokens: 0,
      costUsd: 0,
      latencyMs: 1,
      outcome: "ok",
      error: null,
    });

    const task = await runtime.createTask({ title: "Small win" });
    await runtime.completeTask(task.id);
    const hype = await waitFor(async () => (await store.getHype(task.id))?.message ?? undefined);
    expect(hype).toBe('Task cleared: "Small win". Momentum secured.');
    expect((await store.listTurns(5))[0]?.outcome).toBe("budget_exhausted");
  });

  it("logs one turn per model request with usage", async () => {
    const { runtime, store } = await coach();
    const task = await runtime.createTask({ title: "Ship it" });
    await runtime.completeTask(task.id);
    await waitFor(async () => (await store.getHype(task.id))?.message ?? undefined);
    const turns = await store.listTurns(10);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ trigger: "hype", provider: "faux", outcome: "ok" });
    expect(turns[0]?.inputTokens).toBeGreaterThan(0);
    expect((await runtime.snapshot()).budget.tokensUsedToday).toBe(
      turns[0]!.inputTokens + turns[0]!.outputTokens,
    );
  });
});

describe("tasks and hype", () => {
  it("keeps the deployer's provider account out of what visitors see", async () => {
    const { runtime, store, events, scripted } = await coach();
    scripted.push(
      fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "400: Request refused for model `m` in organization `org_01abcDEF` on tokens",
      }),
    );
    const task = await runtime.createTask({ title: "Refused" });
    await runtime.completeTask(task.id);
    const hype = await waitFor(async () => {
      const current = await store.getHype(task.id);
      return current?.message ? current : undefined;
    });
    expect(hype.source).toBe("fallback");
    const turns = await runtime.turns(10);
    expect(turns[0]?.error).toContain("organization `org_[redacted]`");
    const seen = JSON.stringify([events, await runtime.snapshot(), turns]);
    expect(seen).not.toContain("org_01abcDEF");
  });

  it("creates a task under the client's id, once", async () => {
    const { runtime, store } = await coach();
    const first = await runtime.createTask({ id: "task_client123", title: "Mine" });
    const retry = await runtime.createTask({ id: "task_client123", title: "Mine" });
    expect(first.id).toBe("task_client123");
    expect(retry).toEqual(first);
    expect((await store.listTasks()).filter((t) => t.title === "Mine")).toHaveLength(1);
  });

  it("hypes a directly completed task once", async () => {
    const { runtime, store, events } = await coach();
    const task = await runtime.createTask({ title: "Inbox zero" });
    await runtime.completeTask(task.id);
    await runtime.updateTask(task.id, { status: "open" });
    await runtime.completeTask(task.id);
    await waitFor(async () => (await store.getHype(task.id))?.message ?? undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events.filter((e) => e.type === "hype")).toHaveLength(1);
    expect((await store.getHype(task.id))?.source).toBe("ai");
    expect((await store.listTurns(10)).filter((t) => t.trigger === "hype")).toHaveLength(1);
  });

  it("seeds the v1 default timers once", async () => {
    const { store } = await coach();
    expect((await store.listTimers()).map((t) => t.label)).toEqual([
      "Hydration",
      "Eye Rest (20-20-20)",
    ]);
  });
});

describe("sessions", () => {
  it("fires care-timer nudges on the server and re-arms", async () => {
    const { runtime, store, events } = await coach();
    for (const timer of await store.listTimers())
      await runtime.updateTimer(timer.id, { enabled: false });
    const timer = await runtime.createTimer({ label: "Stretch", intervalSeconds: 1 });
    const session = await runtime.startSession();

    const nudges = await waitFor(async () => {
      const list = await store.listNudges(session.id);
      return list.length >= 2 ? list : undefined;
    }, 4_000);
    expect(nudges[0]).toMatchObject({
      timerId: timer.id,
      message: "Nudge: sip some water.",
      source: "ai",
    });
    expect(nudges[1]!.firedAt - nudges[0]!.firedAt).toBeGreaterThanOrEqual(1_000);
    expect(events.filter((e) => e.type === "nudge").length).toBeGreaterThanOrEqual(2);
    expect((await store.getTimer(timer.id))?.nextFireAt).toBeGreaterThan(nudges[1]!.firedAt);
  });

  it("wraps up from real history", async () => {
    const { runtime, store, events, prompts } = await coach();
    const session = await runtime.startSession();
    const task = await runtime.createTask({ title: "Refactor billing" });
    await runtime.createTask({ title: "Plan the offsite" });
    await runtime.completeTask(task.id);

    const ended = await runtime.endSession();
    expect(ended).toMatchObject({
      id: session.id,
      status: "ended",
      endReason: "user",
      debrief: "Debrief: a calm, solid session.",
      debriefSource: "ai",
    });
    expect((await store.listTimers()).every((t) => t.nextFireAt === null)).toBe(true);
    const wrapUp = prompts.find((prompt) => prompt.includes("Write the debrief"));
    expect(wrapUp).toContain("Refactor billing");
    expect(wrapUp).toContain("Plan the offsite");
    const statuses = events.flatMap((e) =>
      e.type === "session.updated" ? [e.session.status] : [],
    );
    expect(statuses).toEqual(["active", "wrapping_up", "wrapping_up", "ended"]);
  });

  it("ends a session by itself at the maximum length", async () => {
    const { runtime, store } = await coach({ maxSessionMs: 300 });
    const session = await runtime.startSession();
    const ended = await waitFor(async () => {
      const current = await store.getSession(session.id);
      return current?.status === "ended" ? current : undefined;
    }, 4_000);
    expect(ended.endReason).toBe("max_length");
    expect(ended.debrief).toBeTruthy();
  });

  it("refuses intervals below the configured minimum", async () => {
    const { runtime } = await coach({ minTimerIntervalSeconds: 60 });
    await expect(
      runtime.createTimer({ label: "Too fast", intervalSeconds: 5 }),
    ).rejects.toMatchObject({
      code: "bad_request",
    });
  });
});
