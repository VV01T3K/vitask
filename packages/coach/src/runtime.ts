import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  Harness,
  type Conversation,
  type ConversationId,
  type Report,
  type Storage,
  type TaskId,
  type Wake,
} from "@earendil-works/pi-durable";
import {
  PROTOCOL_VERSION,
  type CareTimer,
  type CreateTaskBody,
  type CreateTimerBody,
  type ServerEvent,
  type Session,
  type Snapshot,
  type Task,
  type TurnLogEntry,
  type UpdateTaskBody,
  type UpdateTimerBody,
} from "@vitask/protocol";

import { budgetStatus } from "./budget.ts";
import { DEFAULT_CONFIG, type CoachConfig } from "./config.ts";
import type { CoachDeps } from "./deps.ts";
import * as ops from "./operations.ts";
import type { WorkspaceStore } from "./store.ts";
import { createCoachTasks, type CoachTasks } from "./tasks.ts";

const ctx = BACKGROUND_CONTEXT;
const SYSTEM_CONVERSATION_KEY = "systemConversationId";

export type CoachRuntimeOptions = {
  /** pi-durable storage: SQLite in a Durable Object, `MemoryStorage` in tests and evals. */
  readonly storage: Storage;
  readonly store: WorkspaceStore;
  readonly models: Models;
  readonly config?: Partial<CoachConfig>;
  readonly publish?: (event: ServerEvent) => void;
  readonly now?: () => number;
  /** A host that wakes itself passes `onWake` and arms in `beforeWork`; see the pi-durable Durable Object example. */
  readonly onWake?: (wake: Wake) => void;
  readonly beforeWork?: () => Promise<void>;
  readonly onReport?: (report: Report) => void;
  readonly newId?: (prefix: string) => string;
};

const defaultId = (prefix: string) =>
  `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;

/**
 * One user's workspace over one storage: the pi-durable Harness, the durable tasks in which the coach writes, and the
 * user-facing operations. Runtime-agnostic: a Durable Object hosts it in Workers, a test or an eval in Node.
 */
export class CoachRuntime {
  readonly deps: CoachDeps;
  readonly #harness: Harness;

  private constructor(deps: CoachDeps, harness: Harness) {
    this.deps = deps;
    this.#harness = harness;
  }

  static async open(options: CoachRuntimeOptions): Promise<CoachRuntime> {
    const config = { ...DEFAULT_CONFIG, ...options.config };
    const handles: {
      harness?: Harness;
      system?: Conversation;
      tasks?: CoachTasks;
    } = {};
    const need = <T>(value: T | undefined, name: string): T => {
      if (value === undefined) throw new Error(`${name} is not open yet`);
      return value;
    };
    const deps: CoachDeps = {
      store: options.store,
      config,
      models: options.models,
      now: options.now ?? Date.now,
      publish: options.publish ?? (() => {}),
      beforeWork: options.beforeWork ?? (async () => {}),
      harness: () => need(handles.harness, "harness"),
      system: () => need(handles.system, "system conversation"),
      tasks: () => need(handles.tasks, "tasks"),
      newId: options.newId ?? defaultId,
    };
    const tasks = createCoachTasks(deps);
    handles.tasks = tasks;
    const registry = createRegistry();
    registry.install(defineExtension({ name: "vitask-coach", tasks: Object.values(tasks) }));

    const harness = await Harness.open(
      options.storage,
      {
        models: options.models,
        registry,
        identity: { attribution: null },
        now: deps.now,
        onWake: options.onWake,
        onReport: options.onReport,
      },
      ctx,
    );
    handles.harness = harness;

    handles.system = await openSystemConversation(harness, options.store);

    const runtime = new CoachRuntime(deps, harness);
    await ops.seedWorkspace(deps);
    await ops.reconcile(deps);
    return runtime;
  }

  get harness(): Harness {
    return this.#harness;
  }

  wake(): Wake {
    return this.#harness.wake();
  }

  /** Starts task scheduling: due sleeps and work a previous process left. */
  resume(): void {
    this.#harness.resume();
  }

  async close(): Promise<void> {
    await this.#harness.close(ctx);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Reads

  async snapshot(): Promise<Snapshot> {
    const { store, config } = this.deps;
    const session = (await store.getActiveSession()) ?? (await store.getLatestSession()) ?? null;
    return {
      protocol: PROTOCOL_VERSION,
      tasks: await store.listTasks(),
      timers: await store.listTimers(),
      session,
      nudges: session ? await store.listNudges(session.id) : [],
      hypes: await store.listHypes(20),
      budget: await budgetStatus(store, config, this.deps.now()),
    };
  }

  turns(limit: number): Promise<TurnLogEntry[]> {
    return this.deps.store.listTurns(limit);
  }

  // -------------------------------------------------------------------------------------------------------------
  // The user's own actions.

  createTask({ id, ...input }: CreateTaskBody): Promise<Task> {
    return ops.createTask(this.deps, input, id);
  }

  updateTask(id: string, body: UpdateTaskBody): Promise<Task> {
    return ops.updateTask(this.deps, id, body);
  }

  completeTask(id: string): Promise<Task> {
    return ops.updateTask(this.deps, id, { status: "done" });
  }

  async deleteTask(id: string): Promise<void> {
    await ops.deleteTask(this.deps, id);
  }

  createTimer(body: CreateTimerBody): Promise<CareTimer> {
    return ops.createTimer(this.deps, body);
  }

  updateTimer(id: string, body: UpdateTimerBody): Promise<CareTimer> {
    return ops.updateTimer(this.deps, id, body);
  }

  deleteTimer(id: string): Promise<void> {
    return ops.deleteTimer(this.deps, id);
  }

  startSession(): Promise<Session> {
    return ops.startSession(this.deps);
  }

  /** Ends the session and waits up to `waitMs` for the debrief; the session is returned either way. */
  async endSession(waitMs = 25_000): Promise<Session> {
    const session = await ops.endSession(this.deps, "user");
    const taskId = (await this.deps.store.getSessionTasks(session.id)).wrapUpTaskId;
    if (taskId !== null && waitMs > 0) {
      const signal = AbortSignal.timeout(waitMs);
      // A timeout cancels only this wait, never the wrap-up.
      await this.#harness
        .waitForTask(taskId as TaskId, withAbortSignal(signal, ctx))
        .catch(() => undefined);
    }
    return (await this.deps.store.getSession(session.id)) ?? session;
  }
}

async function openSystemConversation(
  harness: Harness,
  store: WorkspaceStore,
): Promise<Conversation> {
  const stored = await store.getMeta(SYSTEM_CONVERSATION_KEY);
  if (stored !== undefined) {
    const existing = await harness.conversation(Number(stored) as ConversationId, ctx);
    if (existing) return existing;
  }
  const created = await harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
  await store.setMeta(SYSTEM_CONVERSATION_KEY, String(created.id));
  return created;
}
