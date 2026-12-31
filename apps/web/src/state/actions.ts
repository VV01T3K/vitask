import {
  AgentChange,
  AgentChangesResponse,
  CareTimer,
  type ConnectedAgent,
  ConnectedAgentsResponse,
  CreateTaskBody,
  CreateTimerBody,
  HUMAN_PATH,
  HumanCheck,
  type HumanProof,
  invalidInput,
  Nudge,
  Session,
  Snapshot,
  SplitBody,
  SplitResponse,
  STRICT,
  Task,
  TurnLogResponse,
  UpdateTimerBody,
  type Urgency,
} from "@vitask/protocol";
import * as Schema from "effect/Schema";

import { type request as httpFn, RequestFailed, toUiError } from "./api.ts";
import type { Store } from "./store.ts";
import type { Op, OpResult, UiError } from "./types.ts";
import { opTarget } from "./view.ts";

export type ActionDeps = {
  store: Store;
  http: typeof httpFn;
  now: () => number;
  newId: () => string;
  /** Shows an error that has no inline place (a failed checkbox click, a failed delete). */
  notify: (error: UiError) => void;
};

const decodeTask = Schema.decodeResult(CreateTaskBody, STRICT);
const decodeNotes = Schema.decodeResult(SplitBody, STRICT);
const decodeTimer = Schema.decodeResult(CreateTimerBody, STRICT);
const decodeTimerChange = Schema.decodeResult(UpdateTimerBody, STRICT);

/** Input that does not match the contract, as the inline error the forms show. */
function invalid(error: Schema.SchemaError): UiError {
  const { issues, ...refusal } = invalidInput(error);
  return { ...refusal, message: issues[0]?.message ?? refusal.message, issues };
}

const NoContent = Schema.Undefined;

/** The debrief takes as long as its models do, one after the other. */
const DEBRIEF_WITHIN_MS = 120_000;
/** Ending a session does not wait longer than this for what is still being saved. */
const SAVED_WITHIN_MS = 5_000;

/** Two models can each take their full time. */
const SPLIT_WITHIN_MS = 60_000;

export type Actions = ReturnType<typeof createActions>;

export function createActions({ store, http, now, newId, notify }: ActionDeps) {
  const { dispatch } = store;
  /** Server time, which is what everything the server saves is dated by. */
  const serverNow = () => now() + store.getState().clockOffsetMs;
  /**
   * The last write to each task and timer. The next one to the same row waits for it, so the server gets them in the
   * order the user made them; so does the first one to a step for its task. Resolves to the reason when the row does not
   * exist because creating it failed.
   */
  const writes = new Map<string, Promise<UiError | null>>();

  /** Shows `op` at once, sends the request, then keeps the server's answer or rolls back. */
  async function optimistic<T>(
    op: Op,
    request: () => Promise<T>,
    toResult: (value: T) => OpResult,
  ): Promise<UiError | null> {
    dispatch({ type: "op.begin", op });
    const row = opTarget(op);
    const parent = op.kind === "task.create" ? op.task.parentId : null;
    const earlier = writes.get(row) ?? (parent === null ? undefined : writes.get(parent));
    const send = async () => {
      const missing = earlier && (await earlier);
      if (missing) throw new RequestFailed(missing);
      return request();
    };
    const sent = send();
    const write = sent.then(
      () => null,
      async (error: unknown) =>
        op.kind === "task.create" ? toUiError(error) : ((await earlier) ?? null),
    );
    writes.set(row, write);
    void write.then(() => writes.get(row) === write && writes.delete(row));
    try {
      dispatch({ type: "op.commit", opId: op.id, result: toResult(await sent) });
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
    return reportFailure(
      optimistic({ id: newId(), kind: "task.patch", taskId, patch }, request, (task) => ({ task })),
    );
  }

  return {
    /** Loads the first snapshot over HTTP; it also sets the workspace cookie the WebSocket needs. */
    async bootstrap(): Promise<UiError | null> {
      const sentAt = now();
      try {
        const snapshot = await http("GET", "/api/snapshot", Snapshot);
        dispatch({ type: "snapshot", snapshot, receivedAt: Math.round((sentAt + now()) / 2) });
        return null;
      } catch (error) {
        return toUiError(error);
      }
    },

    /** The key to check with that the visitor is human, or null when the workspace needs no check. */
    humanCheck: async (): Promise<string | null> =>
      (await http("GET", HUMAN_PATH, HumanCheck)).siteKey,

    confirmHuman: (token: string): Promise<void> =>
      http("POST", HUMAN_PATH, Schema.Void, { token } satisfies typeof HumanProof.Type),

    addTask(input: typeof CreateTaskBody.Encoded): Promise<UiError | null> {
      const parsed = decodeTask(input);
      if (parsed._tag === "Failure") return Promise.resolve(invalid(parsed.failure));
      const body = { ...parsed.success, id: parsed.success.id ?? `task_${newId()}` };
      const at = serverNow();
      const task: Task = {
        id: body.id,
        title: body.title,
        notes: body.notes ?? "",
        status: "open",
        parentId: body.parentId ?? null,
        estimateMinutes: body.estimateMinutes ?? null,
        urgency: body.urgency ?? null,
        order: Number.MAX_SAFE_INTEGER,
        createdAt: at,
        updatedAt: at,
        completedAt: null,
      };
      return optimistic(
        { id: newId(), kind: "task.create", task },
        () => http("POST", "/api/tasks", Task, body),
        (created) => ({ task: created }),
      );
    },

    /** Has the coach turn notes into tasks; resolves to how many came out. */
    async splitNotes(id: string, text: string): Promise<{ added: number } | { error: UiError }> {
      const parsed = decodeNotes({ id, text });
      if (parsed._tag === "Failure") return { error: invalid(parsed.failure) };
      try {
        const options = { withinMs: SPLIT_WITHIN_MS };
        return await http("POST", "/api/tasks/split", SplitResponse, parsed.success, options);
      } catch (error) {
        return { error: toUiError(error) };
      }
    },

    /** Has the coach add the first steps of a task; resolves to why it has none. */
    async breakDown(taskId: string): Promise<UiError | null> {
      try {
        const options = { withinMs: SPLIT_WITHIN_MS };
        const path = `/api/tasks/${taskId}/steps`;
        const { added } = await http("POST", path, SplitResponse, undefined, options);
        return added > 0
          ? null
          : { code: "internal", message: "The coach has no steps for this right now." };
      } catch (error) {
        return toUiError(error);
      }
    },

    completeTask(taskId: string) {
      return patchTask(taskId, { status: "done", completedAt: serverNow() }, () =>
        http("POST", `/api/tasks/${taskId}/complete`, Task),
      );
    },

    reopenTask(taskId: string) {
      return patchTask(taskId, { status: "open", completedAt: null }, () =>
        http("PATCH", `/api/tasks/${taskId}`, Task, { status: "open" }),
      );
    },

    setEstimate(taskId: string, estimateMinutes: number | null) {
      return patchTask(taskId, { estimateMinutes }, () =>
        http("PATCH", `/api/tasks/${taskId}`, Task, { estimateMinutes }),
      );
    },

    /** Null leaves it to the coach. */
    setUrgency(taskId: string, urgency: Urgency | null) {
      return patchTask(taskId, { urgency }, () =>
        http("PATCH", `/api/tasks/${taskId}`, Task, { urgency }),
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
        const timer = await http("POST", "/api/timers", CareTimer, parsed.success);
        // No op to drop: `op.commit` only folds the answer into the server state.
        dispatch({ type: "op.commit", opId: "", result: { timer } });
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
        () => http("PATCH", `/api/timers/${timerId}`, CareTimer, parsed.success),
        (timer) => ({ timer }),
      );
    },

    deleteTimer(timerId: string) {
      return reportFailure(
        optimistic(
          { id: newId(), kind: "timer.delete", timerId },
          () => http("DELETE", `/api/timers/${timerId}`, NoContent),
          () => ({ deletedTimerId: timerId }),
        ),
      );
    },

    dismissNudge(nudge: Nudge) {
      return reportFailure(
        optimistic(
          { id: newId(), kind: "nudge.dismiss", nudge },
          () => http("POST", `/api/nudges/${nudge.id}/dismiss`, Nudge),
          (dismissed) => ({ nudge: dismissed }),
        ),
      );
    },

    async startSession(): Promise<UiError | null> {
      return sessionRequest("/api/session/start");
    },

    /** Resolves when the server has the debrief (or gave up waiting for it). */
    async endSession(): Promise<UiError | null> {
      // The debrief is about what the user did until now, so that has to be there first.
      await Promise.race([
        Promise.all(writes.values()),
        new Promise((done) => setTimeout(done, SAVED_WITHIN_MS)),
      ]);
      return sessionRequest("/api/session/end", DEBRIEF_WITHIN_MS);
    },

    async loadTurns(): Promise<UiError | null> {
      try {
        const { turns } = await http("GET", "/api/turns?limit=500", TurnLogResponse);
        dispatch({ type: "turns.loaded", turns });
        return null;
      } catch (error) {
        return toUiError(error);
      }
    },

    async loadChanges(): Promise<UiError | null> {
      try {
        const { changes } = await http("GET", "/api/changes?limit=200", AgentChangesResponse);
        dispatch({ type: "changes.loaded", changes });
        return null;
      } catch (error) {
        return toUiError(error);
      }
    },

    /** The tasks and timers it puts back arrive as live updates. */
    async undoChange(id: string): Promise<UiError | null> {
      try {
        const change = await http("POST", `/api/changes/${id}/undo`, AgentChange);
        dispatch({ type: "message", message: { type: "agent.change", change } });
        return null;
      } catch (error) {
        return toUiError(error);
      }
    },

    /** Finds out whether the browser still has this workspace: `http` tells the page when it does not. */
    async checkWorkspace(): Promise<void> {
      await http("GET", "/api/turns?limit=1", TurnLogResponse).catch(() => {});
    },

    async connectedAgents(): Promise<readonly ConnectedAgent[] | UiError> {
      try {
        return (await http("GET", "/api/agents", ConnectedAgentsResponse)).agents;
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

  async function sessionRequest(path: string, withinMs?: number): Promise<UiError | null> {
    try {
      const session = await http(
        "POST",
        path,
        Session,
        undefined,
        withinMs === undefined ? {} : { withinMs },
      );
      dispatch({ type: "message", message: { type: "session.updated", session } });
      return null;
    } catch (error) {
      return toUiError(error);
    }
  }
}
