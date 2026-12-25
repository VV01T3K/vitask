import {
  LIMITS,
  PROTOCOL_VERSION,
  refuse,
  type CareTimer,
  type CreateTaskBody,
  type CreateTimerBody,
  type Hype,
  type Nudge,
  type Session,
  type Snapshot,
  type Task,
  type UpdateTaskBody,
  type UpdateTimerBody,
} from "@vitask/protocol";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";

import { Settings } from "./config.ts";
import { Alarm, Events } from "./host.ts";
import { newId } from "./ids.ts";
import {
  HYPE_SYSTEM,
  hypePrompt,
  NUDGE_SYSTEM,
  nudgePrompt,
  WRAPUP_SYSTEM,
  wrapUpPrompt,
} from "./prompts.ts";
import { Store } from "./store.ts";
import { Writer } from "./writer.ts";

/** Something the coach owes the user. `key` names it, so it never runs twice at once. */
type Job = { readonly key: string; readonly run: Effect.Effect<void> };

const noTask = (id: string) => refuse("not_found", `No task with id ${id}.`);
const noTimer = (id: string) => refuse("not_found", `No timer with id ${id}.`);

/**
 * One user's agent: their tasks, care timers and focus sessions, and the texts it writes about them.
 *
 * The database is the to-do list of the agent itself. A hype without a text, a timer whose time has come and a session
 * that is wrapping up are jobs; `wake` does the due ones, and each job writes its result in the same transaction that
 * makes it no longer due. So a crash at any point only means that the next `wake` does the job again.
 */
export class Coach extends Context.Service<Coach>()("@vitask/coach/Coach", {
  make: Effect.gen(function* () {
    const store = yield* Store;
    const writer = yield* Writer;
    const events = yield* Events;
    const alarm = yield* Alarm;
    const settings = yield* Settings;
    const running = yield* FiberMap.make<string, void, never>();

    // ---------------------------------------------------------------------------------------------------------------
    // Jobs

    const writeHype = Effect.fn("Coach.writeHype")(function* (hype: Hype) {
      const { text, source } = yield* writer.write({
        trigger: "hype",
        runId: `hype:${hype.taskId}`,
        system: HYPE_SYSTEM,
        prompt: hypePrompt(hype.taskTitle),
        fallback: `Task cleared: "${hype.taskTitle}". Momentum secured.`,
      });
      const written = yield* store.writeHype(hype.taskId, text, source);
      if (written) yield* events.publish({ type: "hype", hype: written });
    });

    const completedSince = (since: number) =>
      Effect.map(store.tasks, (tasks) =>
        tasks.filter((task) => task.completedAt !== null && task.completedAt >= since),
      );

    const writeNudge = Effect.fn("Coach.writeNudge")(function* (
      session: Session,
      timer: CareTimer,
      firedAt: number,
    ) {
      const completed = yield* completedSince(session.startedAt);
      const { text, source } = yield* writer.write({
        trigger: "nudge",
        runId: `nudge:${timer.id}:${firedAt}`,
        system: NUDGE_SYSTEM,
        prompt: nudgePrompt({ ...timer, completedThisSession: completed.length }),
        fallback: `${timer.purpose || timer.label}. Stand up, roll your shoulders and take a slow breath before diving back in.`,
      });
      const fired = yield* store.transaction(
        Effect.gen(function* () {
          // While the model was writing, the user may have stopped, changed or deleted the timer, or ended the session.
          const current = yield* store.timer(timer.id);
          if (current?.nextFireAt !== firedAt) return undefined;
          const now = yield* Clock.currentTimeMillis;
          const nudge: Nudge = {
            id: newId("nudge"),
            sessionId: session.id,
            timerId: timer.id,
            timerLabel: timer.label,
            message: text,
            source,
            firedAt,
          };
          yield* store.insertNudge(nudge);
          const next = yield* store.updateTimer(timer.id, {
            // After downtime longer than an interval, the missed fires are skipped instead of sent in a burst.
            nextFireAt: Math.max(firedAt + current.intervalSeconds * 1000, now + 1000),
            updatedAt: now,
          });
          return { nudge, next };
        }),
      );
      if (!fired) return;
      yield* events.publish({ type: "nudge", nudge: fired.nudge });
      if (fired.next) yield* events.publish({ type: "timer.upserted", timer: fired.next });
    });

    /** Writes the debrief from the session's real history, which closes the session. */
    const wrapUp = Effect.fn("Coach.wrapUp")(function* (session: Session) {
      const end = session.endedAt ?? (yield* Clock.currentTimeMillis);
      const completed = (yield* completedSince(session.startedAt)).filter(
        (task) => task.completedAt !== null && task.completedAt <= end,
      );
      const stillOpen = (yield* store.tasks).filter(
        (task) => task.status === "open" && task.parentId === null,
      );
      const nudges = yield* store.nudges(session.id);
      const focusMinutes = Math.max(0, Math.round((end - session.startedAt) / 60_000));
      const { text, source } = yield* writer.write({
        trigger: "wrapup",
        runId: `wrapup:${session.id}`,
        system: WRAPUP_SYSTEM,
        prompt: wrapUpPrompt({
          focusMinutes,
          completed: completed.map((task) => task.title),
          stillOpen: stillOpen.map((task) => task.title),
          breaks: nudges.map((nudge) => nudge.timerLabel),
        }),
        fallback: `Session complete: ${focusMinutes} minutes of focus, ${completed.length} tasks done and ${nudges.length} breaks taken. A solid balance of deep work and resets.`,
      });
      const ended = yield* store.moveSession(session.id, "wrapping_up", {
        status: "ended",
        debrief: text,
        debriefSource: source,
      });
      if (ended) yield* events.publish({ type: "session.updated", session: ended });
    });

    /** Everything that is due at `now`. */
    const dueJobs = Effect.fnUntraced(function* (now: number) {
      const jobs: Job[] = (yield* store.unwrittenHypes).map((hype) => ({
        key: `hype:${hype.taskId}`,
        run: writeHype(hype),
      }));
      const session = yield* store.openSession;
      if (session?.status === "wrapping_up")
        jobs.push({ key: `wrapup:${session.id}`, run: wrapUp(session) });
      if (session?.status === "active") {
        for (const timer of yield* store.timers) {
          const at = timer.nextFireAt;
          if (at !== null && at <= now)
            jobs.push({ key: `nudge:${timer.id}:${at}`, run: writeNudge(session, timer, at) });
        }
      }
      return jobs;
    });

    /** Starts the due jobs that are not running yet and returns the fibers of all of them. */
    const startDue = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const session = yield* store.openSession;
      if (session?.status === "active" && session.maxEndsAt <= now)
        yield* stopSession(session, "max_length");
      return yield* Effect.forEach(yield* dueJobs(now), (job) => {
        const fiber = FiberMap.getUnsafe(running, job.key);
        return fiber._tag === "Some"
          ? Effect.succeed(fiber.value)
          : FiberMap.run(running, job.key, job.run);
      });
    });

    /** Sets the alarm to when the next job is due; for one that is still running that is in the past, so at once. */
    const setAlarm = Effect.flatMap(store.nextDue, alarm.set);

    /**
     * What the alarm runs: does everything that is due, then sets the next alarm. It fails when a job fails, so the
     * host tries again with its own backoff.
     */
    const wake = startDue.pipe(
      Effect.flatMap(Fiber.joinAll),
      Effect.andThen(setAlarm),
      Effect.withSpan("Coach.wake"),
    );

    /**
     * Runs after every change that can make work. The jobs start at once, next to whatever else is running, and the
     * alarm backs them up: it keeps the host awake until they are done and repeats them after a crash.
     */
    const kick = Effect.andThen(startDue, setAlarm);

    // ---------------------------------------------------------------------------------------------------------------
    // Tasks

    const createTask = Effect.fn("Coach.createTask")(function* ({ id, ...input }: CreateTaskBody) {
      const parentId = input.parentId ?? null;
      const { task, isNew } = yield* store.transaction(
        Effect.gen(function* () {
          const tasks = yield* store.tasks;
          const existing = tasks.find((other) => other.id === id);
          if (existing) return { task: existing, isNew: false };
          if (tasks.length >= LIMITS.tasksTotal)
            return yield* refuse(
              "limit_reached",
              `A workspace holds at most ${LIMITS.tasksTotal} tasks.`,
            );
          const siblings = tasks.filter((other) => other.parentId === parentId);
          if (parentId !== null) {
            const parent = tasks.find((other) => other.id === parentId);
            if (!parent) return yield* noTask(parentId);
            if (parent.parentId !== null)
              return yield* refuse("limit_reached", "Steps cannot have steps of their own.");
            if (siblings.length >= LIMITS.stepsPerTask)
              return yield* refuse(
                "limit_reached",
                `A task has at most ${LIMITS.stepsPerTask} steps.`,
              );
          }
          const now = yield* Clock.currentTimeMillis;
          const created: Task = {
            id: id ?? newId("task"),
            title: input.title,
            notes: input.notes ?? "",
            status: "open",
            parentId,
            estimateMinutes: input.estimateMinutes ?? null,
            order: siblings.reduce((max, other) => Math.max(max, other.order), 0) + 1,
            createdAt: now,
            updatedAt: now,
            completedAt: null,
          };
          yield* store.insertTask(created);
          return { task: created, isNew: true };
        }),
      );
      if (isNew) yield* events.publish({ type: "task.upserted", task });
      return task;
    });

    /** Completing a task records when, and has the coach write a short celebration, once per task. */
    const updateTask = Effect.fn("Coach.updateTask")(function* (id: string, body: UpdateTaskBody) {
      const now = yield* Clock.currentTimeMillis;
      const { task, claimed } = yield* store.transaction(
        Effect.gen(function* () {
          const before = yield* store.task(id);
          if (!before) return yield* noTask(id);
          const status = body.status ?? before.status;
          const completing = status === "done" && before.status !== "done";
          const updated = yield* store.updateTask(id, {
            ...body,
            completedAt: completing ? now : status === "done" ? before.completedAt : null,
            updatedAt: now,
          });
          if (!updated) return yield* noTask(id);
          const hype = completing
            ? yield* store.claimHype({
                taskId: id,
                taskTitle: updated.title,
                sessionId: (yield* store.openSession)?.id ?? null,
                message: null,
                source: null,
                createdAt: now,
              })
            : undefined;
          return { task: updated, claimed: hype !== undefined };
        }),
      );
      yield* events.publish({ type: "task.upserted", task });
      if (claimed) yield* kick;
      return task;
    });

    const deleteTask = Effect.fn("Coach.deleteTask")(function* (id: string) {
      const removed = yield* store.deleteTask(id);
      if (removed.length === 0) return yield* noTask(id);
      yield* Effect.forEach(removed, (taskId) =>
        events.publish({ type: "task.deleted", id: taskId }),
      );
    });

    // ---------------------------------------------------------------------------------------------------------------
    // Care timers

    const checkInterval = (seconds: number | undefined) =>
      seconds !== undefined && seconds < settings.minTimerIntervalSeconds
        ? refuse(
            "bad_request",
            `Timers fire at most every ${settings.minTimerIntervalSeconds} seconds.`,
          )
        : Effect.void;

    /** When a timer (re)started at `now` fires: only during an active session, and only if it is on. */
    const firstFire = Effect.fnUntraced(function* (
      timer: Pick<CareTimer, "enabled" | "intervalSeconds">,
      now: number,
    ) {
      const session = yield* store.openSession;
      return session?.status === "active" && timer.enabled
        ? now + timer.intervalSeconds * 1000
        : null;
    });

    const createTimer = Effect.fn("Coach.createTimer")(function* (body: CreateTimerBody) {
      yield* checkInterval(body.intervalSeconds);
      const now = yield* Clock.currentTimeMillis;
      const timer = yield* store.transaction(
        Effect.gen(function* () {
          if ((yield* store.timers).length >= LIMITS.timersTotal)
            return yield* refuse(
              "limit_reached",
              `A workspace holds at most ${LIMITS.timersTotal} timers.`,
            );
          const enabled = body.enabled ?? true;
          const created: CareTimer = {
            id: newId("timer"),
            label: body.label,
            purpose: body.purpose ?? "",
            instructions: body.instructions ?? "",
            intervalSeconds: body.intervalSeconds,
            enabled,
            icon: body.icon ?? "clock",
            color: body.color ?? "#4f8fea",
            isDefault: false,
            nextFireAt: yield* firstFire({ ...body, enabled }, now),
            createdAt: now,
            updatedAt: now,
          };
          yield* store.insertTimer(created);
          return created;
        }),
      );
      yield* events.publish({ type: "timer.upserted", timer });
      yield* kick;
      return timer;
    });

    /** Turning a timer on or changing its interval starts its countdown over. */
    const updateTimer = Effect.fn("Coach.updateTimer")(function* (
      id: string,
      body: UpdateTimerBody,
    ) {
      yield* checkInterval(body.intervalSeconds);
      const now = yield* Clock.currentTimeMillis;
      const timer = yield* store.transaction(
        Effect.gen(function* () {
          const before = yield* store.timer(id);
          if (!before) return yield* noTimer(id);
          const after = { ...before, ...body };
          const restart =
            after.enabled !== before.enabled || after.intervalSeconds !== before.intervalSeconds;
          const updated = yield* store.updateTimer(id, {
            ...body,
            nextFireAt: restart ? yield* firstFire(after, now) : before.nextFireAt,
            updatedAt: now,
          });
          return updated ?? (yield* noTimer(id));
        }),
      );
      yield* events.publish({ type: "timer.upserted", timer });
      yield* kick;
      return timer;
    });

    const deleteTimer = Effect.fn("Coach.deleteTimer")(function* (id: string) {
      if (!(yield* store.deleteTimer(id))) return yield* noTimer(id);
      yield* events.publish({ type: "timer.deleted", id });
      yield* kick;
    });

    // ---------------------------------------------------------------------------------------------------------------
    // Sessions

    /** Starts every timer that is on. A session that is already open is returned as it is. */
    const startSession = Effect.fn("Coach.startSession")(function* () {
      const now = yield* Clock.currentTimeMillis;
      const { session, started } = yield* store.transaction(
        Effect.gen(function* () {
          const open = yield* store.openSession;
          if (open) return { session: open, started: undefined };
          const created: Session = {
            id: newId("session"),
            status: "active",
            startedAt: now,
            endedAt: null,
            endReason: null,
            maxEndsAt: now + settings.maxSessionMs,
            debrief: null,
            debriefSource: null,
          };
          yield* store.insertSession(created);
          return { session: created, started: yield* setTimers(now) };
        }),
      );
      if (!started) return session;
      yield* events.publish({ type: "session.updated", session });
      yield* publishTimers(started);
      yield* kick;
      return session;
    });

    /** Gives every timer the next fire time that fits the current session; returns the ones that changed. */
    const setTimers = Effect.fnUntraced(function* (now: number) {
      const changed: CareTimer[] = [];
      for (const timer of yield* store.timers) {
        const nextFireAt = yield* firstFire(timer, now);
        if (nextFireAt === timer.nextFireAt) continue;
        const updated = yield* store.updateTimer(timer.id, { nextFireAt, updatedAt: now });
        if (updated) changed.push(updated);
      }
      return changed;
    });

    const publishTimers = (timers: readonly CareTimer[]) =>
      Effect.forEach(timers, (timer) => events.publish({ type: "timer.upserted", timer }), {
        discard: true,
      });

    /** Moves an active session to `wrapping_up`, which stops the timers and makes the debrief due. */
    const stopSession = Effect.fnUntraced(function* (
      session: Session,
      endReason: NonNullable<Session["endReason"]>,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const stopped = yield* store.transaction(
        Effect.gen(function* () {
          const moved = yield* store.moveSession(session.id, "active", {
            status: "wrapping_up",
            endedAt: now,
            endReason,
          });
          return moved && { session: moved, timers: yield* setTimers(now) };
        }),
      );
      if (!stopped) return;
      yield* events.publish({ type: "session.updated", session: stopped.session });
      yield* publishTimers(stopped.timers);
    });

    /** Ends the session and waits for the debrief, but not longer than `patience`; it is written either way. */
    const endSession = Effect.fn("Coach.endSession")(function* (patience = 25_000) {
      const session = yield* store.openSession;
      if (!session) return yield* refuse("no_active_session", "There is no active session.");
      yield* stopSession(session, "user");
      yield* kick;
      const debrief = FiberMap.getUnsafe(running, `wrapup:${session.id}`);
      if (debrief._tag === "Some")
        yield* Fiber.await(debrief.value).pipe(Effect.timeoutOption(patience));
      return (yield* store.session(session.id)) ?? session;
    });

    // ---------------------------------------------------------------------------------------------------------------

    const snapshot = Effect.gen(function* (): Effect.fn.Return<Snapshot> {
      const session = (yield* store.latestSession) ?? null;
      return {
        protocol: PROTOCOL_VERSION,
        tasks: yield* store.tasks,
        timers: yield* store.timers,
        session,
        nudges: session ? yield* store.nudges(session.id) : [],
        hypes: yield* store.hypes(20),
        budget: yield* writer.budget,
      };
    }).pipe(Effect.withSpan("Coach.snapshot"));

    // Work that a previous process left behind, including one whose alarm was given up on.
    yield* setAlarm;

    return {
      wake,
      snapshot,
      turns: store.turns,
      createTask,
      updateTask,
      deleteTask,
      createTimer,
      updateTimer,
      deleteTimer,
      startSession,
      endSession,
    };
  }),
}) {
  /** The coach on any SQLite `SqlClient`; the host adds the model, the alarm and the event sink. */
  static readonly layer = Layer.effect(Coach, Coach.make).pipe(
    Layer.provide(Writer.layer),
    Layer.provideMerge(Store.layer),
  );
}
