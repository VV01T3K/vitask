import type {
  AgentChange,
  CareTimer,
  ErrorCode,
  Nudge,
  ServerMessage,
  Snapshot,
  Task,
  TurnLogEntry,
} from "@vitask/protocol";

/** An error as the UI shows it: a server error code, or one of the client's own. */
export type UiError = {
  code: ErrorCode | "network" | "invalid_response";
  message: string;
  issues?: readonly { readonly path: string; readonly message: string }[];
};

/**
 * `connecting`: first attempt. `open`: live. `reconnecting`: lost, a retry is scheduled at `retryAt`.
 * `offline`: the browser reports no network; the next try waits for it to come back.
 */
export type Connection =
  | { status: "connecting" }
  | { status: "open" }
  | { status: "reconnecting"; attempt: number; retryAt: number }
  | { status: "offline" };

/** A direct user action shown before the server confirms it; dropped on commit or rollback. */
export type Op =
  | { id: string; kind: "task.create"; task: Task }
  | { id: string; kind: "task.patch"; taskId: string; patch: Partial<Task> }
  | { id: string; kind: "task.delete"; taskId: string }
  | { id: string; kind: "timer.patch"; timerId: string; patch: Partial<CareTimer> }
  | { id: string; kind: "timer.delete"; timerId: string }
  | { id: string; kind: "nudge.dismiss"; nudge: Nudge };

/** What the server answered to an op, folded into the confirmed state on commit. */
export type OpResult =
  | { task: Task }
  | { timer: CareTimer }
  | { nudge: Nudge }
  | { deletedTaskId: string }
  | { deletedTimerId: string };

export type State = {
  connection: Connection;
  /** The server's state: the last snapshot with every event since applied. Null until the first one. */
  server: Snapshot | null;
  /** Estimated server clock minus the local clock, for countdowns to server timestamps. */
  clockOffsetMs: number;
  ops: readonly Op[];
  /** Newest first. */
  turns: readonly TurnLogEntry[];
  turnsLoaded: boolean;
  /** What the user's own agents did, newest first. */
  changes: readonly AgentChange[];
  changesLoaded: boolean;
  /**
   * The nudge that each timer rings for, by timer id: the last one that arrived while the page was open. It rings only
   * while that nudge waits for the user; one that waits without being here was missed, and stays silent.
   */
  ringing: Record<string, string>;
};

/** Everything after the greeting, which is a snapshot. */
export type LiveMessage = Exclude<ServerMessage, { type: "hello" }>;

export type Action =
  | { type: "connection"; connection: Connection }
  | { type: "message"; message: LiveMessage }
  /** `receivedAt` is by the local clock. */
  | { type: "snapshot"; snapshot: Snapshot; receivedAt: number }
  | { type: "op.begin"; op: Op }
  | { type: "op.commit"; opId: string; result: OpResult }
  | { type: "op.rollback"; opId: string }
  | { type: "turns.loaded"; turns: readonly TurnLogEntry[] }
  | { type: "changes.loaded"; changes: readonly AgentChange[] };
