import * as Schema from "effect/Schema";

import { PROTOCOL_VERSION, Snapshot } from "./api.ts";
import {
  AgentChange,
  BudgetStatus,
  CareTimer,
  Hype,
  Id,
  NextTask,
  Nudge,
  Session,
  Task,
  TaskSize,
  TaskTiming,
  TurnLogEntry,
} from "./domain.ts";
import { ApiError } from "./errors.ts";

const message = <const Type extends string, const Fields extends Schema.Struct.Fields>(
  type: Type,
  fields: Fields,
) => Schema.Struct({ type: Schema.Literal(type), ...fields });

/**
 * Events change the client's copy of the snapshot. The server sends `hello` with a full snapshot on every connect
 * (and in answer to `resync`), then one event per change. Applying events in order keeps the copy equal to a fresh
 * snapshot; a client that falls behind (a reconnect) asks for a new snapshot instead of replaying.
 */
const events = [
  message("task.upserted", { task: Task }),
  message("task.deleted", { id: Id }),
  message("timer.upserted", { timer: CareTimer }),
  message("timer.deleted", { id: Id }),
  message("session.updated", { session: Session }),
  /** A timer fired just now. */
  message("nudge", { nudge: Nudge }),
  message("nudge.dismissed", { nudge: Nudge }),
  message("hype", { hype: Hype }),
  message("task.sized", { size: TaskSize }),
  message("task.timed", { timing: TaskTiming }),
  message("task.suggested", { next: NextTask }),
  /** An agent changed something, or the user undid it; comes after the events of the change itself. */
  message("agent.change", { change: AgentChange }),
  message("turn.logged", { turn: TurnLogEntry }),
  message("budget.updated", { budget: BudgetStatus }),
] as const;

export const ServerEvent = Schema.Union(events);
export type ServerEvent = typeof ServerEvent.Type;

export const ServerMessage = Schema.Union([
  ...events,
  message("hello", {
    protocol: Schema.Literal(PROTOCOL_VERSION),
    /** For `WORKSPACE_HEADER`. */
    workspaceId: Schema.String,
    snapshot: Snapshot,
  }),
  /** The server could not read a client message. */
  message("error", { error: ApiError.fields.error }),
  message("pong", {}),
]);
export type ServerMessage = typeof ServerMessage.Type;

/** The socket only carries changes to the client; the user's actions go over HTTP. */
export const ClientMessage = Schema.Union([message("ping", {}), message("resync", {})]);
export type ClientMessage = typeof ClientMessage.Type;

/**
 * WebSocket path; clients pass `?protocol=<PROTOCOL_VERSION>` and the server refuses other versions. With `&timezone=`,
 * such as Europe/Warsaw, they say where the user's days begin.
 */
export const WS_PATH = "/api/ws";

/**
 * The workspace that a request is meant for. Which one it reaches follows from the cookies, and those change under an
 * open page when a sign-in ends or another tab signs in. The Worker then refuses, instead of using the wrong one.
 */
export const WORKSPACE_HEADER = "X-Vitask-Workspace";
