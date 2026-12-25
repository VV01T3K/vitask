import { z } from "zod";

import { ApiError, PROTOCOL_VERSION, Snapshot } from "./api.ts";
import { BudgetStatus, CareTimer, Hype, Id, Nudge, Session, Task, TurnLogEntry } from "./domain.ts";

/**
 * Events change the client's copy of the snapshot. The server sends `hello` with a full snapshot on every connect
 * (and in answer to `resync`), then one event per change. Applying events in order keeps the copy equal to a fresh
 * snapshot; a client that falls behind (a reconnect) asks for a new snapshot instead of replaying.
 */
export const ServerEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("task.upserted"), task: Task }),
  z.object({ type: z.literal("task.deleted"), id: Id }),
  z.object({ type: z.literal("timer.upserted"), timer: CareTimer }),
  z.object({ type: z.literal("timer.deleted"), id: Id }),
  z.object({ type: z.literal("session.updated"), session: Session }),
  z.object({ type: z.literal("nudge"), nudge: Nudge }),
  z.object({ type: z.literal("hype"), hype: Hype }),
  z.object({ type: z.literal("turn.logged"), turn: TurnLogEntry }),
  z.object({ type: z.literal("budget.updated"), budget: BudgetStatus }),
]);
export type ServerEvent = z.infer<typeof ServerEvent>;

export const ServerMessage = z.union([
  ServerEvent,
  z.discriminatedUnion("type", [
    z.object({
      type: z.literal("hello"),
      protocol: z.literal(PROTOCOL_VERSION),
      snapshot: Snapshot,
    }),
    /** The server could not read a client message. */
    z.object({ type: z.literal("error"), error: ApiError.shape.error }),
    z.object({ type: z.literal("pong") }),
  ]),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

/** The socket only carries changes to the client; the user's actions go over HTTP. */
export const ClientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ping") }),
  z.object({ type: z.literal("resync") }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

/** WebSocket path; clients pass `?protocol=<PROTOCOL_VERSION>` and the server refuses other versions. */
export const WS_PATH = "/api/ws";
