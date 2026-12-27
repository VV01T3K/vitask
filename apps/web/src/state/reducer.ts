import type { ServerEvent, Snapshot } from "@vitask/protocol";

import type { Action, OpResult, State } from "./types.ts";

export const initialState: State = {
  connection: { status: "connecting" },
  server: null,
  clockOffsetMs: 0,
  ops: [],
  turns: [],
  turnsLoaded: false,
  changes: [],
  changesLoaded: false,
  firing: {},
};

const TURNS_KEPT = 200;
const CHANGES_KEPT = 200;
const HYPES_KEPT = 20;

type WithId = { id: string };
type Versioned = WithId & { updatedAt: number };

function upsert<T extends WithId>(list: readonly T[], item: T): readonly T[] {
  const index = list.findIndex((existing) => existing.id === item.id);
  if (index === -1) return [...list, item];
  return list.map((existing, i) => (i === index ? item : existing));
}

/** Upsert that ignores an older copy (an event can arrive after the HTTP answer of a later change). */
function upsertVersioned<T extends Versioned>(list: readonly T[], item: T): readonly T[] {
  const existing = list.find((entry) => entry.id === item.id);
  if (existing && existing.updatedAt > item.updatedAt) return list;
  return upsert(list, item);
}

function remove<T extends WithId>(list: readonly T[], id: string): readonly T[] {
  return list.some((item) => item.id === id) ? list.filter((item) => item.id !== id) : list;
}

/** A log with newer copies of some entries; the rest stays, such as what arrived live after a request was sent. */
function mergeLog<T extends WithId & { at: number }>(
  log: readonly T[],
  entries: readonly T[],
  kept: number,
): readonly T[] {
  const known = new Set(entries.map((entry) => entry.id));
  return [...entries, ...log.filter((entry) => !known.has(entry.id))]
    .toSorted((a, b) => b.at - a.at)
    .slice(0, kept);
}

function applyEvent(server: Snapshot, event: ServerEvent): Snapshot {
  switch (event.type) {
    case "task.upserted":
      return { ...server, tasks: upsertVersioned(server.tasks, event.task) };
    case "task.deleted":
      // Steps go with their task.
      return {
        ...server,
        tasks: server.tasks.filter((task) => task.id !== event.id && task.parentId !== event.id),
      };
    case "timer.upserted":
      return { ...server, timers: upsertVersioned(server.timers, event.timer) };
    case "timer.deleted":
      return { ...server, timers: remove(server.timers, event.id) };
    case "session.updated": {
      const sameSession = server.session?.id === event.session.id;
      return { ...server, session: event.session, nudges: sameSession ? server.nudges : [] };
    }
    case "nudge":
      return { ...server, nudges: upsert(server.nudges, event.nudge) };
    case "hype": {
      const others = server.hypes.filter((hype) => hype.taskId !== event.hype.taskId);
      return { ...server, hypes: [event.hype, ...others].slice(0, HYPES_KEPT) };
    }
    case "budget.updated":
      return { ...server, budget: event.budget };
    case "turn.logged":
    case "agent.change":
      return server; // kept outside the snapshot, see `reduce`
  }
}

function commit(server: Snapshot, result: OpResult): Snapshot {
  if ("task" in result) return applyEvent(server, { type: "task.upserted", task: result.task });
  if ("timer" in result) return applyEvent(server, { type: "timer.upserted", timer: result.timer });
  if ("deletedTaskId" in result)
    return applyEvent(server, { type: "task.deleted", id: result.deletedTaskId });
  return applyEvent(server, { type: "timer.deleted", id: result.deletedTimerId });
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const { [key]: _removed, ...rest } = record;
  return rest;
}

function onSnapshot(state: State, snapshot: Snapshot): State {
  const timerIds = new Set(snapshot.timers.map((timer) => timer.id));
  const sessionActive = snapshot.session?.status === "active";
  const firing = Object.fromEntries(
    Object.entries(state.firing).filter(([timerId]) => sessionActive && timerIds.has(timerId)),
  );
  return { ...state, server: snapshot, firing };
}

function onEvent(state: State, event: ServerEvent): State {
  if (event.type === "turn.logged") {
    if (state.turns.some((turn) => turn.id === event.turn.id)) return state;
    return { ...state, turns: [event.turn, ...state.turns].slice(0, TURNS_KEPT) };
  }
  if (event.type === "agent.change")
    return { ...state, changes: mergeLog(state.changes, [event.change], CHANGES_KEPT) };
  if (!state.server) return state; // the coming hello covers it
  const server = applyEvent(state.server, event);
  let next: State = { ...state, server };
  switch (event.type) {
    case "nudge":
      next = { ...next, firing: { ...next.firing, [event.nudge.timerId]: event.nudge } };
      break;
    case "timer.deleted":
      next = { ...next, firing: withoutKey(next.firing, event.id) };
      break;
    case "session.updated":
      if (event.session.status !== "active") next = { ...next, firing: {} };
      break;
  }
  return next;
}

export function reduce(state: State, action: Action): State {
  switch (action.type) {
    case "connection":
      return { ...state, connection: action.connection };
    case "snapshot":
      return {
        ...onSnapshot(state, action.snapshot),
        clockOffsetMs: action.clockOffsetMs ?? state.clockOffsetMs,
      };
    case "message": {
      const { message } = action;
      if (message.type === "hello") return onSnapshot(state, message.snapshot);
      if (message.type === "error" || message.type === "pong") return state;
      return onEvent(state, message);
    }
    case "op.begin":
      return { ...state, ops: [...state.ops, action.op] };
    case "op.commit":
      return {
        ...state,
        ops: remove(state.ops, action.opId),
        server: state.server ? commit(state.server, action.result) : state.server,
      };
    case "op.rollback":
      return { ...state, ops: remove(state.ops, action.opId) };
    case "turns.loaded":
      return {
        ...state,
        turns: mergeLog(state.turns, action.turns, TURNS_KEPT),
        turnsLoaded: true,
      };
    case "changes.loaded":
      return {
        ...state,
        changes: mergeLog(state.changes, action.changes, CHANGES_KEPT),
        changesLoaded: true,
      };
    case "nudge.dismiss":
      return { ...state, firing: withoutKey(state.firing, action.timerId) };
  }
}
