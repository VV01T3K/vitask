import {
  AgentChange,
  AgentChangesResponse,
  CareTimer,
  type ConnectedAgent,
  ConnectedAgentsResponse,
  CreateTaskBody,
  CreateTimerBody,
  invalidInput,
  Session,
  Snapshot,
  STRICT,
  Task,
  TurnLogResponse,
  UpdateTimerBody,
} from "@vitask/protocol";
import * as Schema from "effect/Schema";

import { type http as httpFn, RequestFailed, toUiError } from "./api.ts";
import type { Store } from "./store.ts";
import type { Op, OpResult, UiError } from "./types.ts";

export type ActionDeps = {
  store: Store;
  http: typeof httpFn;
  now: () => number;
  newId: () => string;
  /** Shows an error that has no inline place (a failed checkbox click, a failed delete). */
  notify: (error: UiError) => void;
};

const decodeTask = Schema.decodeResult(CreateTaskBody, STRICT);
const decodeTimer = Schema.decodeResult(CreateTimerBody, STRICT);
const decodeTimerChange = Schema.decodeResult(UpdateTimerBody, STRICT);

/** Input that does not match the contract, as the inline error the forms show. */
function invalid(error: Schema.SchemaError): UiError {
  const { issues, ...refusal } = invalidInput(error);
  return { ...refusal, message: issues[0]?.message ?? refusal.message, issues };
}

const NoContent = Schema.Undefined;

export type Actions = ReturnType<typeof createActions>;

export function createActions({ store, http, now, newId, notify }: ActionDeps) {
  const { dispatch } = store;
  /** The tasks on their way to the server, which cannot change them before it has them. */
  const creating = new Map<string, Promise<UiError | null>>();

  /** Shows `op` at once, sends the request, then keeps the server's answer or rolls back. */
  async function optimistic<T>(
    op: Op,
    request: () => Promise<T>,
    toResult: (value: T) => OpResult,
  ): Promise<UiError | null> {
    dispatch({ type: "op.begin", op });
    try {
      dispatch({ type: "op.commit", opId: op.id, result: toResult(await request()) });
      return null;
    } catch (error) {
      dispatch({ type: "op.rollback", opId: op.id });
      return toUiError(error);
    }
  }

  const reportFailure = async (pending: Promise<UiError | null>) => {
    const error = await pending;
    if (error) notify(error);
  };

  function patchTask(taskId: string, patch: Partial<Task>, request: () => Promise<Task>) {
    const send = async () => {
      const failure = await creating.get(taskId);
      if (failure) throw new RequestFailed(failure);
      return request();
    };
    return reportFailure(
      optimistic({ id: newId(), kind: "task.patch", taskId, patch }, send, (task) => ({ task })),
    );
  }

  return {
    /** Loads the first snapshot over HTTP; it also sets the workspace cookie the WebSocket needs. */
    async bootstrap(): Promise<UiError | null> {
      const sentAt = now();
      try {
        const { data, serverDate } = await http("GET", "/api/snapshot", Snapshot);
        // `Date` has whole seconds: only a skew larger than that rounding is worth correcting.
        const offset = serverDate === null ? 0 : serverDate - (sentAt + now()) / 2;
        dispatch({
          type: "snapshot",
          snapshot: data,
          clockOffsetMs: Math.abs(offset) > 1_500 ? offset : 0,
        });
        return null;
      } catch (error) {
        return toUiError(error);
      }
    },

    addTask(input: typeof CreateTaskBody.Encoded): Promise<UiError | null> {
      const parsed = decodeTask(input);
      if (parsed._tag === "Failure") return Promise.resolve(invalid(parsed.failure));
      const body = { ...parsed.success, id: parsed.success.id ?? `task_${newId()}` };
      const at = now();
      const task: Task = {
        id: body.id,
        title: body.title,
        notes: body.notes ?? "",
        status: "open",
        parentId: body.parentId ?? null,
        estimateMinutes: body.estimateMinutes ?? null,
        order: Number.MAX_SAFE_INTEGER,
        createdAt: at,
        updatedAt: at,
        completedAt: null,
      };
      const saved = optimistic(
        { id: newId(), kind: "task.create", task },
        async () => (await http("POST", "/api/tasks", Task, body)).data,
        (created) => ({ task: created }),
      );
      creating.set(task.id, saved);
      return saved.finally(() => creating.delete(task.id));
    },

    completeTask(taskId: string) {
      return patchTask(
        taskId,
        { status: "done", completedAt: now() },
        async () => (await http("POST", `/api/tasks/${taskId}/complete`, Task)).data,
      );
    },

    reopenTask(taskId: string) {
      return patchTask(
        taskId,
        { status: "open", completedAt: null },
        async () => (await http("PATCH", `/api/tasks/${taskId}`, Task, { status: "open" })).data,
      );
    },

    setEstimate(taskId: string, estimateMinutes: number | null) {
      return patchTask(
        taskId,
        { estimateMinutes },
        async () => (await http("PATCH", `/api/tasks/${taskId}`, Task, { estimateMinutes })).data,
      );
    },

    deleteTask(taskId: string) {
      return reportFailure(
        optimistic(
          { id: newId(), kind: "task.delete", taskId },
          () => http("DELETE", `/api/tasks/${taskId}`, NoContent),
          () => ({ deletedTaskId: taskId }),
        ),
      );
    },

    /** Not optimistic: the form stays open with the server's answer. */
    async createTimer(input: typeof CreateTimerBody.Encoded): Promise<UiError | null> {
      const parsed = decodeTimer(input);
      if (parsed._tag === "Failure") return invalid(parsed.failure);
      try {
        const { data } = await http("POST", "/api/timers", CareTimer, parsed.success);
        // No op to drop: `op.commit` only folds the answer into the server state.
        dispatch({ type: "op.commit", opId: "", result: { timer: data } });
        return null;
      } catch (error) {
        return toUiError(error);
      }
    },

    updateTimer(timerId: string, input: typeof UpdateTimerBody.Encoded): Promise<UiError | null> {
      const parsed = decodeTimerChange(input);
      if (parsed._tag === "Failure") return Promise.resolve(invalid(parsed.failure));
      return optimistic(
        { id: newId(), kind: "timer.patch", timerId, patch: parsed.success },
        async () => (await http("PATCH", `/api/timers/${timerId}`, CareTimer, parsed.success)).data,
        (timer) => ({ timer }),
      );
    },

    deleteTimer(timerId: string) {
      dispatch({ type: "nudge.dismiss", timerId });
      return reportFailure(
        optimistic(
          { id: newId(), kind: "timer.delete", timerId },
          () => http("DELETE", `/api/timers/${timerId}`, NoContent),
          () => ({ deletedTimerId: timerId }),
        ),
      );
    },

    dismissNudge(timerId: string) {
      dispatch({ type: "nudge.dismiss", timerId });
    },

    async startSession(): Promise<UiError | null> {
      return sessionRequest("/api/session/start");
    },

    /** Resolves when the server has the debrief (or gave up waiting for it). */
    async endSession(): Promise<UiError | null> {
      return sessionRequest("/api/session/end");
    },

    async loadTurns(): Promise<UiError | null> {
      try {
        const { data } = await http("GET", "/api/turns?limit=100", TurnLogResponse);
        dispatch({ type: "turns.loaded", turns: data.turns });
        return null;
      } catch (error) {
        return toUiError(error);
      }
    },

    async loadChanges(): Promise<UiError | null> {
      try {
        const { data } = await http("GET", "/api/changes?limit=100", AgentChangesResponse);
        dispatch({ type: "changes.loaded", changes: data.changes });
        return null;
      } catch (error) {
        return toUiError(error);
      }
    },

    /** The tasks and timers it puts back arrive as live updates. */
    async undoChange(id: string): Promise<void> {
      try {
        const { data } = await http("POST", `/api/changes/${id}/undo`, AgentChange);
        dispatch({ type: "message", message: { type: "agent.change", change: data } });
      } catch (error) {
        notify(toUiError(error));
      }
    },

    async connectedAgents(): Promise<readonly ConnectedAgent[] | UiError> {
      try {
        return (await http("GET", "/api/agents", ConnectedAgentsResponse)).data.agents;
      } catch (error) {
        return toUiError(error);
      }
    },

    async disconnectAgent(id: string): Promise<UiError | null> {
      try {
        await http("DELETE", `/api/agents/${encodeURIComponent(id)}`, NoContent);
        return null;
      } catch (error) {
        return toUiError(error);
      }
    },
  };

  async function sessionRequest(path: string): Promise<UiError | null> {
    try {
      const { data } = await http("POST", path, Session);
      dispatch({ type: "message", message: { type: "session.updated", session: data } });
      return null;
    } catch (error) {
      return toUiError(error);
    }
  }
}
