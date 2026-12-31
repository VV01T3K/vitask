import { describe, expect, it } from "bun:test";

import type { Snapshot } from "@vitask/protocol";

import { initialState, reduce } from "../src/state/reducer.ts";
import type { Action, State } from "../src/state/types.ts";
import {
  byUrgency,
  fittingTasks,
  suggestedNext,
  taskTree,
  viewTasks,
  viewTimers,
  waitingNudges,
} from "../src/state/view.ts";
import { change, nudge, session, snapshot, task, timer, turn } from "./fixtures.ts";

const run = (state: State, ...actions: Action[]) => actions.reduce(reduce, state);
const hello = (snap = snapshot()): Action => ({
  type: "snapshot",
  snapshot: snap,
  receivedAt: 1_000,
});
const event = (message: Extract<Action, { type: "message" }>["message"]): Action => ({
  type: "message",
  message,
});
/** The nudge that waits on the timer `w1`, and whether it rings. */
const waits = (state: State) => {
  const waiting = waitingNudges(state).get("w1");
  return waiting && { id: waiting.id, rings: state.ringing.w1 === waiting.id };
};
const ready = (snap = snapshot()) => run(initialState, hello(snap));

describe("snapshot", () => {
  it("hello replaces the server state", () => {
    const state = run(ready(), hello(snapshot({ tasks: [] })));
    expect(state.server?.tasks).toEqual([]);
  });

  it("tells how far off the local clock is", () => {
    const received = { type: "snapshot", snapshot: snapshot({ now: 9_000 }) } as const;
    expect(reduce(initialState, { ...received, receivedAt: 4_000 }).clockOffsetMs).toBe(5_000);
    expect(reduce(initialState, { ...received, receivedAt: 9_100 }).clockOffsetMs).toBe(-100);
  });

  it("keeps a nudge waiting only while its timer runs in the same session", () => {
    const active = snapshot({ session: session(), nudges: [nudge()] });
    const ringing = run(
      ready(snapshot({ session: session() })),
      event({ type: "nudge", nudge: nudge() }),
    );
    expect(waits(run(ringing, hello(active)))).toEqual({ id: "n1", rings: true });
    for (const gone of [
      snapshot({ session: session({ id: "s2" }) }),
      { ...active, session: session({ status: "ended" }) },
      { ...active, timers: [] },
      { ...active, timers: [timer({ enabled: false })] },
      { ...active, nudges: [nudge({ dismissedAt: 6_000 })] },
    ])
      expect(waits(run(ringing, hello(gone)))).toBeUndefined();
  });

  it("shows the latest nudge that was missed, in silence", () => {
    const missed = [nudge(), nudge({ id: "n2", firedAt: 9_000 })];
    const state = ready(snapshot({ session: session(), nudges: missed }));
    expect(waits(state)).toEqual({ id: "n2", rings: false });
    // An earlier one does not take its place.
    const dismissed = nudge({ id: "n2", firedAt: 9_000, dismissedAt: 9_500 });
    expect(waits(run(state, event({ type: "nudge.dismissed", nudge: dismissed })))).toBeUndefined();
    const next = run(state, event({ type: "nudge", nudge: nudge({ id: "n3", firedAt: 12_000 }) }));
    expect(waits(next)).toEqual({ id: "n3", rings: true });
  });

  it("events before the first snapshot are ignored (the hello covers them)", () => {
    const state = reduce(initialState, event({ type: "task.deleted", id: "t1" }));
    expect(state).toBe(initialState);
  });

  it("error and pong leave the state alone", () => {
    const state = ready();
    expect(reduce(state, event({ type: "pong" }))).toBe(state);
    expect(
      reduce(state, event({ type: "error", error: { code: "bad_request", message: "?" } })),
    ).toBe(state);
  });
});

describe("events", () => {
  it("task.upserted inserts and updates, ignoring an older copy", () => {
    let state = run(
      ready(),
      event({ type: "task.upserted", task: task({ id: "t2", title: "New" }) }),
    );
    expect(state.server?.tasks.map((t) => t.id)).toEqual(["t1", "t2"]);
    state = run(
      state,
      event({ type: "task.upserted", task: task({ title: "Renamed", updatedAt: 2_000 }) }),
    );
    expect(state.server?.tasks[0]?.title).toBe("Renamed");
    state = run(
      state,
      event({ type: "task.upserted", task: task({ title: "Stale", updatedAt: 1_500 }) }),
    );
    expect(state.server?.tasks[0]?.title).toBe("Renamed");
  });

  it("task.deleted removes the task and its steps", () => {
    const state = run(
      ready(snapshot({ tasks: [task(), task({ id: "s", parentId: "t1" }), task({ id: "x" })] })),
      event({ type: "task.deleted", id: "t1" }),
    );
    expect(state.server?.tasks.map((t) => t.id)).toEqual(["x"]);
  });

  it("timer.upserted and timer.deleted", () => {
    let state = run(
      ready(),
      event({ type: "timer.upserted", timer: timer({ nextFireAt: 9_000, updatedAt: 2_000 }) }),
    );
    expect(state.server?.timers[0]?.nextFireAt).toBe(9_000);
    state = run(
      state,
      event({ type: "nudge", nudge: nudge() }),
      event({ type: "timer.deleted", id: "w1" }),
    );
    expect(state.server?.timers).toEqual([]);
    expect(waits(state)).toBeUndefined();
  });

  it("session.updated keeps nudges of the same session and clears them for a new one", () => {
    let state = run(
      ready(snapshot({ session: session(), nudges: [nudge()] })),
      event({ type: "session.updated", session: session({ status: "wrapping_up" }) }),
    );
    expect(state.server?.nudges).toHaveLength(1);
    state = run(state, event({ type: "session.updated", session: session({ id: "s2" }) }));
    expect(state.server?.nudges).toEqual([]);
  });

  it("session.updated ignores a copy that is older than what is known", () => {
    const ended = session({ id: "s2", startedAt: 5_000, status: "ended", debrief: "Nice." });
    const state = ready(snapshot({ session: ended }));
    for (const late of [
      session({ id: "s2", startedAt: 5_000, status: "wrapping_up" }),
      session({ id: "s2", startedAt: 5_000 }),
      session({ status: "ended" }),
    ])
      expect(run(state, event({ type: "session.updated", session: late })).server?.session).toEqual(
        ended,
      );
  });

  it("pausing a timer, here or elsewhere, stops its nudge", () => {
    const state = run(
      ready(snapshot({ session: session() })),
      event({ type: "nudge", nudge: nudge() }),
      event({ type: "timer.upserted", timer: timer({ enabled: false, updatedAt: 2_000 }) }),
    );
    expect(waits(state)).toBeUndefined();
  });

  it("nudge is recorded and waits on its timer until dismissed; ending the session clears it", () => {
    let state = run(
      ready(snapshot({ session: session() })),
      event({ type: "nudge", nudge: nudge() }),
    );
    expect(state.server?.nudges).toHaveLength(1);
    expect(waits(state)).toEqual({ id: "n1", rings: true });
    const op = { id: "o", kind: "nudge.dismiss", nudge: nudge() } as const;
    const dismissing = run(state, { type: "op.begin", op });
    expect(waits(dismissing)).toBeUndefined();
    const saved = { nudge: nudge({ dismissedAt: 6_000 }) };
    expect(waits(run(dismissing, { type: "op.commit", opId: "o", result: saved }))).toBeUndefined();
    // Not saved: it is still there, but does not start to ring again.
    expect(waits(run(dismissing, { type: "op.rollback", opId: "o" }))).toEqual({
      id: "n1",
      rings: false,
    });
    state = run(state, event({ type: "session.updated", session: session({ status: "ended" }) }));
    expect(waits(state)).toBeUndefined();
  });

  it("hype replaces the earlier hype of the same task, newest last, and the oldest go", () => {
    const pending = {
      taskId: "t1",
      taskTitle: "Write report",
      sessionId: null,
      message: null,
      source: null,
      createdAt: 1,
    };
    let state = run(ready(), event({ type: "hype", hype: pending }));
    state = run(state, event({ type: "hype", hype: { ...pending, taskId: "t2" } }));
    state = run(
      state,
      event({ type: "hype", hype: { ...pending, message: "Nice!", source: "ai" } }),
    );
    expect(state.server?.hypes.map((h) => [h.taskId, h.message])).toEqual([
      ["t2", null],
      ["t1", "Nice!"],
    ]);
    const hypes = Array.from({ length: 20 }, (_, i) => ({ ...pending, taskId: `h${i}` }));
    const full = run(ready(snapshot({ hypes })), event({ type: "hype", hype: pending }));
    expect(full.server?.hypes.map((h) => h.taskId)).toEqual([
      ...hypes.slice(1).map((h) => h.taskId),
      "t1",
    ]);
  });

  it("task.suggested shows a task to start the running session with, until it is done", () => {
    const next = { sessionId: "s1", taskId: "t1" };
    const suggested = (server: Snapshot) =>
      suggestedNext(
        reduce(
          { ...initialState, server },
          { type: "message", message: { type: "task.suggested", next } },
        ),
      )?.id;
    expect(suggested(snapshot({ session: session() }))).toBe("t1");
    expect(suggested(snapshot({ session: session({ status: "ended" }) }))).toBeUndefined();
    expect(suggested(snapshot({ session: session({ id: "s2" }) }))).toBeUndefined();
    const done = [task({ status: "done", completedAt: 2_000 })];
    expect(suggested(snapshot({ session: session(), tasks: done }))).toBeUndefined();
  });

  it("task.sized offers a guess until the task has an estimate or another title", () => {
    const sized = run(ready(), event({ type: "task.sized", size: { taskId: "t1", minutes: 30 } }));
    expect(sized.server?.sizes).toEqual([{ taskId: "t1", minutes: 30 }]);
    const after = (change: Parameters<typeof task>[0]) =>
      run(sized, event({ type: "task.upserted", task: task({ updatedAt: 2_000, ...change }) }))
        .server?.sizes;
    expect(after({ notes: "more" })).toHaveLength(1);
    expect(after({ estimateMinutes: 15 })).toEqual([]);
    expect(after({ title: "Something else" })).toEqual([]);
  });

  it("task.timed counts until the task has another text", () => {
    const timing = { taskId: "t1", urgency: "now", dueOn: null, stuck: false } as const;
    const timed = run(ready(), event({ type: "task.timed", timing }));
    expect(timed.server?.timings).toEqual([timing]);
    const after = (change: Parameters<typeof task>[0]) =>
      run(timed, event({ type: "task.upserted", task: task({ updatedAt: 2_000, ...change }) }))
        .server?.timings;
    expect(after({ estimateMinutes: 15 })).toHaveLength(1);
    expect(after({ notes: "more" })).toEqual([]);
    expect(after({ title: "Something else" })).toEqual([]);
  });

  it("budget.updated replaces the budget", () => {
    const budget = { dailyTokenLimit: 100, tokensUsedToday: 50 };
    expect(run(ready(), event({ type: "budget.updated", budget })).server?.budget).toEqual(budget);
  });

  it("turn.logged prepends once, also before the turns were loaded", () => {
    const state = run(
      initialState,
      event({ type: "turn.logged", turn: turn() }),
      event({ type: "turn.logged", turn: turn() }),
    );
    expect(state.turns).toHaveLength(1);
    const loaded = run(state, { type: "turns.loaded", turns: [turn({ id: "old", at: 1 })] });
    expect(loaded.turns.map((t) => t.id)).toEqual(["turn1", "old"]);
    expect(loaded.turnsLoaded).toBe(true);
  });

  it("agent.change is listed newest first, and an undo replaces it", () => {
    const state = run(
      ready(),
      event({ type: "agent.change", change: change() }),
      event({ type: "agent.change", change: change({ id: "c2" }) }),
      { type: "changes.loaded", changes: [change(), change({ id: "old", at: 1 })] },
    );
    expect(state.changes.map((one) => one.id)).toEqual(["c1", "c2", "old"]);
    const risky = run(state, event({ type: "agent.change", change: change({ risk: "loss" }) }));
    const reloaded = run(risky, { type: "changes.loaded", changes: [change()] });
    expect(reloaded.changes).toContainEqual(change({ risk: "loss" }));

    const undone = change({ id: "c2", undoable: false, undoneAt: 9_000 });
    const after = run(state, event({ type: "agent.change", change: undone }));
    expect(after.changes).toHaveLength(3);
    expect(after.changes).toContainEqual(undone);
    // A list that was requested before the undo.
    const late = run(after, { type: "changes.loaded", changes: [change({ id: "c2" })] });
    expect(late.changes).toContainEqual(undone);
  });
});

describe("optimistic ops", () => {
  const created = task({ id: "tmp-1", title: "Draft", order: Number.MAX_SAFE_INTEGER });

  it("shows a created task at once and swaps in the server's copy on commit", () => {
    let state = run(ready(), {
      type: "op.begin",
      op: { id: "o1", kind: "task.create", task: created },
    });
    expect(viewTasks(state).map((t) => t.id)).toEqual(["t1", "tmp-1"]);
    state = run(state, {
      type: "op.commit",
      opId: "o1",
      result: { task: task({ id: "t9", title: "Draft" }) },
    });
    expect(viewTasks(state).map((t) => t.id)).toEqual(["t1", "t9"]);
    expect(state.ops).toEqual([]);
  });

  it("rolls back a failed create, patch and delete", () => {
    const base = ready();
    for (const op of [
      { id: "o", kind: "task.create", task: created },
      { id: "o", kind: "task.patch", taskId: "t1", patch: { status: "done" } },
      { id: "o", kind: "task.delete", taskId: "t1" },
      { id: "o", kind: "timer.patch", timerId: "w1", patch: { enabled: false } },
      { id: "o", kind: "timer.delete", timerId: "w1" },
    ] as const) {
      const during = run(base, { type: "op.begin", op });
      expect([viewTasks(during), viewTimers(during)]).not.toEqual([
        viewTasks(base),
        viewTimers(base),
      ]);
      const after = run(during, { type: "op.rollback", opId: "o" });
      expect(viewTasks(after)).toEqual(viewTasks(base));
      expect(viewTimers(after)).toEqual(viewTimers(base));
    }
  });

  it("keeps an in-flight op over a fresh snapshot (a reconnect mid-request)", () => {
    const state = run(
      ready(),
      { type: "op.begin", op: { id: "o", kind: "task.delete", taskId: "t1" } },
      hello(),
    );
    expect(viewTasks(state)).toEqual([]);
  });

  it("does not bring back what was deleted while the answer was on its way", () => {
    const state = run(
      ready(),
      { type: "op.begin", op: { id: "o", kind: "task.patch", taskId: "t1", patch: {} } },
      { type: "op.begin", op: { id: "p", kind: "timer.patch", timerId: "w1", patch: {} } },
      event({ type: "task.deleted", id: "t1" }),
      event({ type: "timer.deleted", id: "w1" }),
      { type: "op.commit", opId: "o", result: { task: task({ updatedAt: 9_000 }) } },
      { type: "op.commit", opId: "p", result: { timer: timer({ updatedAt: 9_000 }) } },
    );
    expect(state.server).toMatchObject({ tasks: [], timers: [] });
  });

  it("commits deletes into the server state", () => {
    const state = run(
      ready(),
      { type: "op.begin", op: { id: "o", kind: "timer.delete", timerId: "w1" } },
      { type: "op.commit", opId: "o", result: { deletedTimerId: "w1" } },
    );
    expect(state.server?.timers).toEqual([]);
  });
});

describe("connection", () => {
  it("tracks the connection state", () => {
    const state = run(initialState, {
      type: "connection",
      connection: { status: "reconnecting", attempt: 2, retryAt: 10 },
    });
    expect(state.connection).toEqual({ status: "reconnecting", attempt: 2, retryAt: 10 });
  });
});

describe("the list of open tasks", () => {
  it("has the most urgent part first, and in it what is due first", () => {
    const { open } = taskTree(
      ["guitar", "report", "rent", "leak", "milk"].map((id, order) => task({ id, order })),
    );
    const timings = new Map(
      (
        [
          ["guitar", "someday", null],
          ["rent", "soon", "2027-01-06"],
          ["leak", "now", null],
          ["milk", "soon", "2027-01-05"],
        ] as const
      ).map(([taskId, urgency, dueOn]) => [taskId, { taskId, urgency, dueOn, stuck: false }]),
    );
    const parts = byUrgency(open, timings, "2027-01-05").map(({ urgency, trees }) => [
      urgency,
      ...trees.map(({ task }) => task.id),
    ]);
    expect(parts).toEqual([
      ["now", "milk", "rent", "leak"],
      ["soon", "report"],
      ["someday", "guitar"],
    ]);
  });
});

describe("what fits in the time there is", () => {
  it("has what is urgent first, then what uses the time best, and steps instead of their task", () => {
    const { open } = taskTree([
      task({ id: "report", estimateMinutes: 60 }),
      task({ id: "call", estimateMinutes: 5 }),
      task({ id: "mail", estimateMinutes: 15 }),
      task({ id: "vague" }),
      task({ id: "trip", estimateMinutes: 10 }),
      task({ id: "book", parentId: "trip", estimateMinutes: 20, order: 1, status: "done" }),
      task({ id: "pack", parentId: "trip", estimateMinutes: 20, order: 2 }),
      task({ id: "leak", urgency: "now", estimateMinutes: 5 }),
    ]);
    const found = (free: number) =>
      fittingTasks(
        byUrgency(open, new Map(), "2027-01-05"),
        (one) => one.estimateMinutes ?? undefined,
        free,
      ).map(({ task: one, partOf }) => (partOf ? [partOf.id, one.id] : one.id));
    expect(found(30)).toEqual(["leak", ["trip", "pack"], "mail", "call"]);
    expect(found(5)).toEqual(["leak", "call"]);
    expect(found(1)).toEqual([]);
  });
});
