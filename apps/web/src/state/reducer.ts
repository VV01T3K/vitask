import {
  type ServerEvent,
  type Session,
  SessionStatus,
  type Snapshot,
  type Task,
} from "@vitask/protocol";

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
  ringing: {},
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

/** The coach's guess is about the title, and only for as long as there is no estimate. */
const keepsSize = ({ tasks }: Snapshot, { id, title, estimateMinutes }: Task) =>
  estimateMinutes === null && tasks.every((task) => task.id !== id || task.title === title);
const unsized = ({ sizes }: Snapshot, taskId: string) =>
  sizes.filter((size) => size.taskId !== taskId);

/** The coach's guess of when is about the words of the task. */
const keepsTiming = ({ tasks }: Snapshot, { id, title, notes }: Task) =>
  tasks.every((task) => task.id !== id || (task.title === title && task.notes === notes));
const untimed = ({ timings }: Snapshot, taskId: string) =>
  timings.filter((timing) => timing.taskId !== taskId);

function applyEvent(server: Snapshot, event: ServerEvent): Snapshot {
  switch (event.type) {
    case "task.upserted":
      return {
        ...server,
        tasks: upsertVersioned(server.tasks, event.task),
        sizes: keepsSize(server, event.task) ? server.sizes : unsized(server, event.task.id),
        timings: keepsTiming(server, event.task) ? server.timings : untimed(server, event.task.id),
      };
    case "task.sized":
      return { ...server, sizes: [...unsized(server, event.size.taskId), event.size] };
    case "task.timed":
      return { ...server, timings: [...untimed(server, event.timing.taskId), event.timing] };
    case "task.suggested":
      return { ...server, next: event.next };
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
    case "nudge.dismissed": {
      // It can be one of an earlier session.
      const known = server.nudges.some((nudge) => nudge.id === event.nudge.id);
      return known ? { ...server, nudges: upsert(server.nudges, event.nudge) } : server;
    }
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
  if ("nudge" in result)
    return applyEvent(server, { type: "nudge.dismissed", nudge: result.nudge });
  if ("deletedTaskId" in result)
    return applyEvent(server, { type: "task.deleted", id: result.deletedTaskId });
  return applyEvent(server, { type: "timer.deleted", id: result.deletedTimerId });
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const { [key]: _removed, ...rest } = record;
  return rest;
}

/** What the user answers goes silent at once, and stays so if the answer cannot be saved. */
function silenced(ringing: State["ringing"], op: Op): State["ringing"] {
  if (op.kind === "nudge.dismiss") return withoutKey(ringing, op.nudge.timerId);
  if (op.kind === "timer.patch" && op.patch.enabled === false)
    return withoutKey(ringing, op.timerId);
  return ringing;
}

function onEvent(state: State, event: ServerEvent): State {
  if (event.type === "turn.logged") {
    if (state.turns.some((turn) => turn.id === event.turn.id)) return state;
    return { ...state, turns: [event.turn, ...state.turns].slice(0, TURNS_KEPT) };
  }
  if (event.type === "agent.change")
    return { ...state, changes: mergeLog(state.changes, [event.change], CHANGES_KEPT) };
  if (!state.server) return state; // the coming hello covers it
  const ringing =
    event.type === "nudge"
      ? { ...state.ringing, [event.nudge.timerId]: event.nudge.id }
      : state.ringing;
  return { ...state, ringing, server: applyEvent(state.server, event) };
}

export function reduce(state: State, action: Action): State {
  switch (action.type) {
    case "connection":
      return { ...state, connection: action.connection };
    case "snapshot":
      return {
        ...state,
        server: action.snapshot,
        clockOffsetMs: action.snapshot.now - action.receivedAt,
      };
    case "message": {
      const { message } = action;
      if (message.type === "error" || message.type === "pong") return state;
      return onEvent(state, message);
    }
    case "op.begin":
      return {
        ...state,
        ops: [...state.ops, action.op],
        ringing: silenced(state.ringing, action.op),
      };
    case "op.commit": {
      const op = state.ops.find((one) => one.id === action.opId);
      const next = { ...state, ops: remove(state.ops, action.opId) };
      return state.server ? { ...next, server: commit(state.server, op, action.result) } : next;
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
      // The list can be older than what arrived live; nothing is undone twice, and a risk that was found stays.
      const live = new Map(state.changes.map((one) => [one.id, one]));
      const changes = action.changes.map((one) => {
        const known = live.get(one.id);
        return known && (known.undoneAt !== null || one.undoneAt === null) ? known : one;
      });
      return {
        ...state,
        changes: mergeLog(state.changes, changes, CHANGES_KEPT),
        changesLoaded: true,
      };
    }
  }
}
