import { type ServerEvent, type Session, SessionStatus, type Snapshot } from "@vitask/protocol";

import type { Action, Op, OpResult, State } from "./types.ts";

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

const TURNS_KEPT = 500;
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

/** Whether a copy of a session is out of date: an answer can arrive after a live update of what came next. */
function isOutdated(session: Session, current: Session): boolean {
  const { literals } = SessionStatus;
  return session.id === current.id
    ? literals.indexOf(session.status) < literals.indexOf(current.status)
    : session.startedAt < current.startedAt;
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
      if (server.session && isOutdated(event.session, server.session)) return server;
      const sameSession = server.session?.id === event.session.id;
      return { ...server, session: event.session, nudges: sameSession ? server.nudges : [] };
    }
    case "nudge":
      return { ...server, nudges: upsert(server.nudges, event.nudge) };
    case "hype": {
      const others = server.hypes.filter((hype) => hype.taskId !== event.hype.taskId);
      return { ...server, hypes: [...others, event.hype].slice(-HYPES_KEPT) };
    }
    case "budget.updated":
      return { ...server, budget: event.budget };
    case "turn.logged":
    case "agent.change":
      return server; // kept outside the snapshot, see `reduce`
  }
}

function commit(server: Snapshot, op: Op | undefined, result: OpResult): Snapshot {
  // What was deleted while the answer was on its way stays deleted.
  if (op?.kind === "task.patch" && !server.tasks.some((task) => task.id === op.taskId))
    return server;
  if (op?.kind === "timer.patch" && !server.timers.some((timer) => timer.id === op.timerId))
    return server;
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

/** The state with another server state. A nudge waits for the user only while its timer runs in its session. */
function withServer(state: State, server: Snapshot): State {
  const { session, timers } = server;
  const waiting = Object.entries(state.firing).filter(
    ([timerId, nudge]) =>
      session?.status === "active" &&
      session.id === nudge.sessionId &&
      timers.some((timer) => timer.id === timerId && timer.enabled),
  );
  const changed = waiting.length < Object.keys(state.firing).length;
  return { ...state, server, firing: changed ? Object.fromEntries(waiting) : state.firing };
}

function onEvent(state: State, event: ServerEvent): State {
  if (event.type === "turn.logged") {
    if (state.turns.some((turn) => turn.id === event.turn.id)) return state;
    return { ...state, turns: [event.turn, ...state.turns].slice(0, TURNS_KEPT) };
  }
  if (event.type === "agent.change")
    return { ...state, changes: mergeLog(state.changes, [event.change], CHANGES_KEPT) };
  if (!state.server) return state; // the coming hello covers it
  const firing =
    event.type === "nudge" ? { ...state.firing, [event.nudge.timerId]: event.nudge } : state.firing;
  return withServer({ ...state, firing }, applyEvent(state.server, event));
}

export function reduce(state: State, action: Action): State {
  switch (action.type) {
    case "connection":
      return { ...state, connection: action.connection };
    case "snapshot":
      return {
        ...withServer(state, action.snapshot),
        clockOffsetMs: action.snapshot.now - action.receivedAt,
      };
    case "message": {
      const { message } = action;
      if (message.type === "error" || message.type === "pong") return state;
      return onEvent(state, message);
    }
    case "op.begin":
      return { ...state, ops: [...state.ops, action.op] };
    case "op.commit": {
      const op = state.ops.find((one) => one.id === action.opId);
      const next = { ...state, ops: remove(state.ops, action.opId) };
      return state.server ? withServer(next, commit(state.server, op, action.result)) : next;
    }
    case "op.rollback":
      return { ...state, ops: remove(state.ops, action.opId) };
    case "turns.loaded":
      return {
        ...state,
        turns: mergeLog(state.turns, action.turns, TURNS_KEPT),
        turnsLoaded: true,
      };
    case "changes.loaded": {
      // The list can be older than what arrived live, and nothing is undone twice.
      const undone = new Map(
        state.changes.flatMap((one) => (one.undoneAt === null ? [] : [[one.id, one] as const])),
      );
      const changes = action.changes.map((one) => undone.get(one.id) ?? one);
      return {
        ...state,
        changes: mergeLog(state.changes, changes, CHANGES_KEPT),
        changesLoaded: true,
      };
    }
    case "nudge.dismiss":
      return { ...state, firing: withoutKey(state.firing, action.timerId) };
  }
}
