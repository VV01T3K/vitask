import {
  type AgentAction,
  type CareTimer,
  type CreateTaskBody,
  type CreateTimerBody,
  dayOf,
  type Hype,
  LIMITS,
  type Nudge,
  PROTOCOL_VERSION,
  refuse,
  type ServerEvent,
  type Session,
  type Snapshot,
  type SplitBody,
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

import {
  Agent,
  changedFields,
  COACH_AGENT,
  type Image,
  type StoredChange,
  toAgentChange,
} from "./changes.ts";
import { Settings } from "./config.ts";
import { Decisions } from "./decider.ts";
import { Alarm, Events, TimeZone } from "./host.ts";
import { newId } from "./ids.ts";
import { Meter } from "./meter.ts";
import { candidates, nextQuestion, suggestedTask } from "./next.ts";
import {
  HYPE_SYSTEM,
  hypePrompt,
  NUDGE_SYSTEM,
  nudgePrompt,
  WRAPUP_SYSTEM,
  wrapUpPrompt,
} from "./prompts.ts";
import { isWorthChecking, riskOf, riskQuestion } from "./risk.ts";
import { sizeQuestion, suggestedMinutes } from "./size.ts";
import { readSplit, SPLIT_SYSTEM, splitLines, splitPrompt } from "./split.ts";
import { readSteps, STEPS_SYSTEM, stepsPrompt } from "./steps.ts";
import { Store } from "./store.ts";
import {
  DAY_MS,
  dayOfAnswer,
  dayQuestion,
  isDated,
  isStuck,
  NO_DAY,
  urgencyQuestion,
} from "./timing.ts";
import { Writer } from "./writer.ts";

/** Room for the longest list that notes can hold. */
const SPLIT_TOKENS = 3_000;

/** Something the coach owes the user. `key` names it, so it never runs twice at once. */
type Job = { readonly key: string; readonly run: Effect.Effect<void> };

const noTask = (id: string) => refuse("not_found", `No task with id ${id}.`);
const noTimer = (id: string) => refuse("not_found", `No timer with id ${id}.`);
const noNudge = (id: string) => refuse("not_found", `No nudge with id ${id}.`);

/** A task for `createTasks`, with its steps. */
export type NewTask = Omit<CreateTaskBody, "id"> & {
  readonly steps?: readonly Pick<CreateTaskBody, "title" | "notes" | "estimateMinutes">[];
};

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
    const meter = yield* Meter;
    const decider = yield* Decisions;
    const events = yield* Events;
    const alarm = yield* Alarm;
    const timeZone = yield* TimeZone;
    const settings = yield* Settings;
    const running = yield* FiberMap.make<string, void, never>();

    /** Sets the alarm to when the next job is due; for one that is still running that is in the past, so at once. */
    const setAlarm = Effect.flatMap(store.nextDue, alarm.set);

    /**
     * Every change goes through this. It sets the alarm in the transaction of the change, so the workspace never owes
     * something that nothing will wake it for.
     */
    const transaction = <A, E, R>(change: Effect.Effect<A, E, R>) =>
      store.transaction(Effect.tap(change, setAlarm));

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
      const fired = yield* transaction(
        Effect.gen(function* () {
          // While the model was writing, the user may have stopped, changed or deleted the timer, or ended the session.
          const current = yield* store.timer(timer.id);
          if (current?.nextFireAt !== firedAt) return undefined;
          const now = yield* Clock.currentTimeMillis;
          if (now >= session.maxEndsAt) return undefined; // the next wake ends the session
          const nudge: Nudge = {
            id: newId("nudge"),
            sessionId: session.id,
            timerId: timer.id,
            timerLabel: timer.label,
            message: text,
            source,
            firedAt,
            dismissedAt: null,
          };
          yield* store.insertNudge(nudge);
          const interval = current.intervalSeconds * 1000;
          const onTime = firedAt + interval;
          const next = yield* store.updateTimer(timer.id, {
            // After downtime longer than an interval, this one nudge stands for all the missed ones.
            nextFireAt: onTime > now ? onTime : now + interval,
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

    /** Guesses how long a task takes. A guess that fails or is not sure is dropped: it is only an offer. */
    const sizeTask = Effect.fn("Coach.sizeTask")(function* (taskId: string) {
      const task = yield* store.task(taskId);
      const minutes = task && (yield* guessMinutes(task));
      const size = yield* transaction(
        // Undefined when the user set an estimate, renamed or deleted the task meanwhile.
        minutes
          ? store.writeSize({ taskId, minutes })
          : Effect.as(store.deleteSize(taskId), undefined),
      );
      if (size) yield* events.publish({ type: "task.sized", size });
    });

    const guessMinutes = Effect.fnUntraced(function* (task: Task) {
      if (!decider) return null;
      const partOf = task.parentId === null ? undefined : yield* store.task(task.parentId);
      const { state, questions } = sizeQuestion(task, partOf);
      const decision = yield* meter.spend({
        trigger: "size",
        runId: `size:${task.id}`,
        model: decider,
        // In the worst case every character is a token.
        most: JSON.stringify({ state, questions }).length,
        ask: decider.decide(state, questions),
      });
      return typeof decision === "string" ? null : suggestedMinutes(decision.answers);
    });

    /** Guesses when a task should be done. Like a size, a guess that fails is dropped. */
    const timeTask = Effect.fn("Coach.timeTask")(function* (claim: {
      readonly taskId: string;
      readonly writtenAt: number;
    }) {
      const task = yield* store.task(claim.taskId);
      const guess = task && (yield* guessTiming(task, claim.writtenAt));
      const now = yield* Clock.currentTimeMillis;
      const timing = yield* transaction(
        guess
          ? store.writeTiming(claim, guess)
          : Effect.as(store.failTiming(claim, now + DAY_MS), undefined),
      );
      if (timing) yield* events.publish({ type: "task.timed", timing });
    });

    const guessTiming = Effect.fnUntraced(function* (task: Task, writtenAt: number) {
      if (!decider) return undefined;
      const now = yield* Clock.currentTimeMillis;
      const zone = yield* timeZone;
      const ask = <Q extends Parameters<typeof decider.decide>[1]>(question: {
        readonly state: object;
        readonly questions: Q;
      }) =>
        meter.spend({
          trigger: "timing",
          runId: `timing:${task.id}`,
          model: decider,
          // In the worst case every character is a token.
          most: JSON.stringify(question).length,
          ask: decider.decide(question.state, question.questions),
        });
      const first = yield* ask(urgencyQuestion(task));
      if (typeof first === "string") return undefined;
      const guess = { urgency: first.answers.urgency.value, stuck: isStuck(first.answers) };
      if (!isDated(first.answers)) return { ...guess, ...NO_DAY };
      const days = { today: dayOf(now, zone), written: dayOf(writtenAt, zone) };
      const second = yield* ask(dayQuestion(task, days));
      return typeof second === "string"
        ? undefined
        : { ...guess, ...dayOfAnswer(second.answers, now) };
    });

    /** Suggests what to start a session with, if one task stands out. Like a size, it is only an offer. */
    const suggestNext = Effect.fn("Coach.suggestNext")(function* (sessionId: string) {
      const taskId = yield* pickNext(sessionId);
      const next = yield* transaction(
        Effect.gen(function* () {
          // While the model was choosing, the user may have ended the session or finished the task.
          const session = yield* store.session(sessionId);
          const task = taskId === undefined ? undefined : yield* store.task(taskId);
          if (session?.status === "active" && task?.status === "open")
            return yield* store.writeNext({ sessionId, taskId: task.id });
          yield* store.deleteNext(sessionId);
          return undefined;
        }),
      );
      if (next) yield* events.publish({ type: "task.suggested", next });
    });

    const pickNext = Effect.fnUntraced(function* (sessionId: string) {
      const tasks = candidates(yield* store.tasks);
      if (!decider || tasks.length < 2) return undefined;
      const { state, questions } = nextQuestion(tasks, yield* Clock.currentTimeMillis);
      const decision = yield* meter.spend({
        trigger: "next",
        runId: `next:${sessionId}`,
        model: decider,
        // In the worst case every character is a token.
        most: JSON.stringify({ state, questions }).length,
        ask: decider.decide(state, questions),
      });
      return typeof decision === "string"
        ? undefined
        : suggestedTask(tasks, decision.answers.next)?.id;
    });

    /** Looks at what an agent changed, and points the user to it if they may regret it. */
    const checkChange = Effect.fn("Coach.checkChange")(function* (change: StoredChange) {
      // What is undone does no harm any more.
      const risk = change.undoneAt === null ? yield* judgeRisk(change) : null;
      const checked = yield* transaction(store.writeRisk(change.id, risk));
      if (risk && checked?.undoneAt === null) yield* publishNote(checked);
    });

    const judgeRisk = Effect.fnUntraced(function* (change: StoredChange) {
      if (!decider) return null;
      const { state, questions } = riskQuestion(change);
      const decision = yield* meter.spend({
        trigger: "risk",
        runId: `risk:${change.id}`,
        model: decider,
        // In the worst case every character is a token.
        most: JSON.stringify({ state, questions }).length,
        ask: decider.decide(state, questions),
      });
      return typeof decision === "string" ? null : riskOf(decision.answers);
    });

    /** Everything that is due at `now`. */
    const dueJobs = Effect.fnUntraced(function* (now: number) {
      const jobs: Job[] = (yield* store.unwrittenHypes).map((hype) => ({
        key: `hype:${hype.taskId}`,
        run: writeHype(hype),
      }));
      for (const { taskId } of yield* store.undecidedSizes)
        jobs.push({ key: `size:${taskId}`, run: sizeTask(taskId) });
      for (const claim of yield* store.dueTimings(now))
        jobs.push({ key: `timing:${claim.taskId}:${claim.writtenAt}`, run: timeTask(claim) });
      for (const { id, taskId, text } of yield* store.unsplitDumps)
        jobs.push({
          key: `split:${id}`,
          run: addFrom(id, taskId === null ? tasksFrom(id, text) : stepsFor(taskId)),
        });
      for (const change of yield* store.uncheckedChanges)
        jobs.push({ key: `risk:${change.id}`, run: checkChange(change) });
      const undecided = yield* store.undecidedNext;
      if (undecided)
        jobs.push({
          key: `next:${undecided.sessionId}`,
          run: suggestNext(undecided.sessionId),
        });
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

    /**
     * Runs a job if it is still due. The list it was started from can be older than the end of the job's last run; from
     * here on no other run of it can start.
     */
    const runJob = Effect.fnUntraced(function* (key: string, now: number) {
      const job = (yield* dueJobs(now)).find((one) => one.key === key);
      if (job) yield* job.run;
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
          : FiberMap.run(running, job.key, runJob(job.key, now));
      });
    });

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
     * alarm that the change set backs them up: it keeps the host awake until they are done and repeats them after a crash.
     */
    const kick = Effect.asVoid(startDue);

    // ---------------------------------------------------------------------------------------------------------------
    // The log of what the user's own agents change

    /** Logs a change when an agent makes it; runs in the transaction of the change. */
    const note = Effect.fnUntraced(function* (
      action: AgentAction,
      title: string,
      images: {
        readonly tasks?: readonly Image<Task>[];
        readonly timers?: readonly Image<CareTimer>[];
      } = {},
    ) {
      const agent = yield* Agent;
      if (!agent) return undefined;
      const changed = { action, tasks: images.tasks ?? [], timers: images.timers ?? [] };
      const change: StoredChange = {
        id: newId("change"),
        at: yield* Clock.currentTimeMillis,
        agentName: agent.name,
        title,
        ...changed,
        undoneAt: null,
        risk: decider && agent !== COACH_AGENT && isWorthChecking(changed) ? "unchecked" : null,
      };
      yield* store.insertChange(change);
      return change;
    });

    const publishNote = (change: StoredChange | undefined) =>
      change
        ? events.publish({ type: "agent.change", change: toAgentChange(change) })
        : Effect.void;

    const deleteTaskRows = (id: string) =>
      Effect.map(store.deleteTask(id), (removed) =>
        // The task first, then its steps.
        removed.toSorted((a, b) => Number(b.id === id) - Number(a.id === id)),
      );

    /**
     * Puts back what an agent changed, if nobody changed the same things since; otherwise it refuses, and the
     * transaction leaves everything as it is.
     */
    const undoChange = Effect.fn("Coach.undoChange")(function* (id: string) {
      const now = yield* Clock.currentTimeMillis;
      const { change, published } = yield* transaction(
        Effect.gen(function* () {
          const found = yield* store.change(id);
          if (!found) return yield* refuse("not_found", `No change with id ${id}.`);
          if (!toAgentChange(found).undoable)
            return yield* refuse(
              "conflict",
              found.undoneAt === null ? "This cannot be undone." : "This is already undone.",
            );
          const changedSince = (title: string) =>
            refuse("conflict", `"${title}" was changed again since, so this cannot be undone.`);
          const undone: ServerEvent[] = [];

          // Steps come after their task, so in reverse a task is handled once its steps are.
          for (const { before, after } of found.tasks.toReversed()) {
            if (!after) {
              if (!before) continue;
              const tasks = yield* store.tasks;
              const steps = tasks.filter((task) => task.parentId === before.parentId);
              if (
                tasks.length >= LIMITS.tasksTotal ||
                (before.parentId !== null && steps.length >= LIMITS.stepsPerTask)
              )
                return yield* refuse("conflict", "There is no room for this task any more.");
              const task = { ...before, updatedAt: now };
              yield* store.insertTask(task);
              yield* claimTiming(task);
              undone.push({ type: "task.upserted", task });
              continue;
            }
            const current = yield* store.task(after.id);
            if (!before) {
              if (!current) continue; // deleted since
              const steps = (yield* store.tasks).some((task) => task.parentId === after.id);
              if (steps || changedFields(after, current).length > 0)
                return yield* changedSince(current.title);
              yield* store.deleteTask(after.id);
              undone.push({ type: "task.deleted", id: after.id });
              continue;
            }
            const fields = changedFields(before, after);
            if (!current || fields.some((field) => current[field] !== after[field]))
              return yield* changedSince(after.title);
            const task = yield* store.updateTask(after.id, {
              ...Object.fromEntries(fields.map((field) => [field, before[field]])),
              ...(fields.includes("status") ? { completedAt: before.completedAt } : {}),
              updatedAt: now,
            });
            if (task) undone.push({ type: "task.upserted", task });
            if (task && isRewritten(before, after)) yield* claimTiming(task);
            // It was not finished after all, so finishing it is still worth a cheer.
            if (fields.includes("status") && after.completedAt !== null)
              yield* store.deleteHype(after.id, after.completedAt);
          }
          for (const { before } of found.tasks) {
            const parentId = before?.parentId;
            if (parentId && !(yield* store.task(parentId)))
              return yield* refuse("conflict", "The task this was a step of is gone.");
          }

          for (const { before, after } of found.timers) {
            if (!after) {
              if (!before) continue;
              if ((yield* store.timers).length >= LIMITS.timersTotal)
                return yield* refuse("conflict", "There is no room for this timer any more.");
              const timer = {
                ...before,
                nextFireAt: yield* firstFire(before, now),
                updatedAt: now,
              };
              yield* store.insertTimer(timer);
              undone.push({ type: "timer.upserted", timer });
              continue;
            }
            const current = yield* store.timer(after.id);
            if (!before) {
              if (!current) continue;
              if (changedFields(after, current).length > 0)
                return yield* changedSince(current.label);
              yield* store.deleteTimer(after.id);
              undone.push({ type: "timer.deleted", id: after.id });
              continue;
            }
            const fields = changedFields(before, after);
            if (!current || fields.some((field) => current[field] !== after[field]))
              return yield* changedSince(after.label);
            const changed = yield* changeTimer(
              current,
              Object.fromEntries(fields.map((field) => [field, before[field]])),
              now,
            );
            if (changed) undone.push(...changed.events);
          }

          const marked = yield* store.markUndone(id, now);
          return { change: marked ?? found, published: undone };
        }),
      );
      yield* Effect.forEach(published, events.publish, { discard: true });
      yield* publishNote(change);
      yield* kick;
      return toAgentChange(change);
    });

    // ---------------------------------------------------------------------------------------------------------------
    // Tasks

    /** The task that `input` makes next to the `existing` ones, or why there cannot be one. */
    const newTask = Effect.fnUntraced(function* (
      existing: readonly Task[],
      { id, ...input }: CreateTaskBody,
    ) {
      const parentId = input.parentId ?? null;
      if (existing.length >= LIMITS.tasksTotal)
        return yield* refuse(
          "limit_reached",
          `A workspace holds at most ${LIMITS.tasksTotal} tasks.`,
        );
      const siblings = existing.filter((other) => other.parentId === parentId);
      if (parentId !== null) {
        const parent = existing.find((other) => other.id === parentId);
        if (!parent) return yield* noTask(parentId);
        if (parent.parentId !== null)
          return yield* refuse("limit_reached", "Steps cannot have steps of their own.");
        if (siblings.length >= LIMITS.stepsPerTask)
          return yield* refuse("limit_reached", `A task has at most ${LIMITS.stepsPerTask} steps.`);
      }
      const now = yield* Clock.currentTimeMillis;
      return {
        id: id ?? newId("task"),
        title: input.title,
        notes: input.notes ?? "",
        status: "open",
        parentId,
        estimateMinutes: input.estimateMinutes ?? null,
        urgency: input.urgency ?? null,
        order: siblings.reduce((max, other) => Math.max(max, other.order), 0) + 1,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      } satisfies Task;
    });

    /** Has the coach guess when a task should be done, now that it has a new text. Steps go with their task. */
    const claimTiming = (task: Task) =>
      decider && task.parentId === null && task.status === "open"
        ? store.claimTiming(task.id, task.updatedAt)
        : Effect.void;
    const isRewritten = (before: Task, after: Task) =>
      before.title !== after.title || before.notes !== after.notes;

    /** The coach guesses how long a new task takes, unless its estimate is given, and when to do it. */
    const insertTask = Effect.fnUntraced(function* (task: Task) {
      yield* store.insertTask(task);
      if (decider && task.estimateMinutes === null) yield* store.claimSize(task.id, task.createdAt);
      yield* claimTiming(task);
    });

    const createTask = Effect.fn("Coach.createTask")(function* (input: CreateTaskBody) {
      const { task, isNew, noted } = yield* transaction(
        Effect.gen(function* () {
          const tasks = yield* store.tasks;
          const existing = tasks.find((other) => other.id === input.id);
          if (existing) return { task: existing, isNew: false };
          const created = yield* newTask(tasks, input);
          yield* insertTask(created);
          const change = yield* note("task.created", created.title, {
            tasks: [{ before: null, after: created }],
          });
          return { task: created, isNew: true, noted: change };
        }),
      );
      if (isNew) yield* events.publish({ type: "task.upserted", task });
      yield* publishNote(noted);
      yield* kick;
      return task;
    });

    /** Adds several tasks with their steps as one change, in a transaction. */
    const addTasks = Effect.fnUntraced(function* (inputs: readonly NewTask[]) {
      const tasks = [...(yield* store.tasks)];
      const added: Task[] = [];
      const add = Effect.fnUntraced(function* (input: CreateTaskBody) {
        const task = yield* newTask(tasks, input);
        yield* insertTask(task);
        tasks.push(task);
        added.push(task);
        return task;
      });
      for (const { steps = [], ...input } of inputs) {
        const task = yield* add(input);
        for (const step of steps) yield* add({ ...step, parentId: task.id });
      }
      const title = added[0]?.title ?? "";
      const change = yield* note(
        "task.created",
        added.length > 1 ? `${title} and ${added.length - 1} more` : title,
        { tasks: added.map((after) => ({ before: null, after })) },
      );
      return { created: added, noted: change };
    });

    const publishTasks = Effect.fnUntraced(function* ({
      created,
      noted,
    }: Effect.Success<ReturnType<typeof addTasks>>) {
      yield* Effect.forEach(created, (task) => events.publish({ type: "task.upserted", task }), {
        discard: true,
      });
      yield* publishNote(noted);
      yield* kick;
    });

    /** Creates several tasks with their steps as one change: all of them, or none. */
    const createTasks = Effect.fn("Coach.createTasks")(function* (inputs: readonly NewTask[]) {
      const added = yield* transaction(addTasks(inputs));
      yield* publishTasks(added);
      return added.created;
    });

    /** The tasks in loose notes. Without a model every line is one, so nothing the user wrote is lost. */
    const tasksFrom = (id: string, text: string) =>
      writer
        .ask(
          {
            trigger: "split",
            runId: `split:${id}`,
            system: SPLIT_SYSTEM,
            prompt: splitPrompt(text),
            maxTokens: SPLIT_TOKENS,
          },
          // One that was cut off misses tasks.
          ({ text: list, cutOff }) => (cutOff ? undefined : readSplit(list)),
        )
        .pipe(Effect.map((tasks) => tasks ?? splitLines(text)));

    const isUnplanned = (tasks: readonly Task[], id: string) =>
      tasks.some((task) => task.id === id && task.parentId === null && task.status === "open") &&
      tasks.every((task) => task.parentId !== id);

    /** The first steps of a task that has none; none without a model. */
    const stepsFor = Effect.fnUntraced(function* (taskId: string) {
      const task = yield* store.task(taskId);
      if (!task || !isUnplanned(yield* store.tasks, taskId)) return [];
      const steps = yield* writer.ask(
        {
          trigger: "steps",
          runId: `steps:${taskId}`,
          system: STEPS_SYSTEM,
          prompt: stepsPrompt(task),
        },
        ({ text }) => readSteps(text),
      );
      return (steps ?? []).map((step) => ({ ...step, parentId: taskId }));
    });

    /** Adds what the coach found, for `splitNotes` and `breakDown`. */
    const addFrom: (id: string, find: Effect.Effect<NewTask[]>) => Effect.Effect<void> = Effect.fn(
      "Coach.addFrom",
    )(
      function* (id, find) {
        const found = yield* find;
        const added = yield* transaction(
          Effect.gen(function* () {
            const tasks = yield* store.tasks;
            // While the model was writing, the user may have finished the task or added steps.
            const wanted = found.filter(
              ({ parentId }) => !parentId || isUnplanned(tasks, parentId),
            );
            const result = wanted.length > 0 ? yield* addTasks(wanted) : undefined;
            yield* store.writeDump(id, result?.created.length ?? 0);
            return result;
          }),
        );
        if (added) yield* publishTasks(added);
      },
      Effect.provideService(Agent, COACH_AGENT),
      Effect.orDie,
    );

    /** Saves notes, has them split into tasks and waits for it; returns how many tasks and steps that made. */
    const splitNotes = Effect.fn("Coach.splitNotes")(function* ({ id, text }: SplitBody) {
      const now = yield* Clock.currentTimeMillis;
      yield* transaction(
        Effect.gen(function* () {
          if (yield* store.dump(id)) return;
          const waiting = (yield* store.unsplitDumps).length + 1;
          const room = LIMITS.tasksTotal - (yield* store.tasks).length;
          if (room < waiting * LIMITS.dumpItems)
            return yield* refuse(
              "limit_reached",
              `There are too many tasks in this workspace to add notes. Delete some first.`,
            );
          yield* store.claimDump({ id, taskId: null, text, createdAt: now });
        }),
      );
      return yield* waitForDump(id);
    });

    /** Has the coach find the first steps of a task and waits for it; returns how many it added. */
    const breakDown = Effect.fn("Coach.breakDown")(function* (taskId: string) {
      const createdAt = yield* Clock.currentTimeMillis;
      const id = yield* transaction(
        Effect.gen(function* () {
          if (!(yield* store.task(taskId))) return yield* noTask(taskId);
          const asked = (yield* store.unsplitDumps).find((dump) => dump.taskId === taskId);
          if (asked) return asked.id;
          const dump = { id: newId("dump"), taskId, text: "", createdAt };
          yield* store.claimDump(dump);
          return dump.id;
        }),
      );
      return yield* waitForDump(id);
    });

    const waitForDump = Effect.fnUntraced(function* (id: string) {
      yield* kick;
      const job = FiberMap.getUnsafe(running, `split:${id}`);
      if (job._tag === "Some") yield* Fiber.join(job.value);
      return (yield* store.dump(id))?.added ?? 0;
    });

    /** Completing a task records when, and has the coach write a short celebration, once per task. */
    const updateTask = Effect.fn("Coach.updateTask")(function* (id: string, body: UpdateTaskBody) {
      const now = yield* Clock.currentTimeMillis;
      const { task, noted } = yield* transaction(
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
          if (updated.estimateMinutes !== null || completing || updated.title !== before.title)
            yield* store.deleteSize(id);
          if (isRewritten(before, updated)) yield* claimTiming(updated);
          if (completing)
            yield* store.claimHype({
              taskId: id,
              taskTitle: updated.title,
              sessionId: (yield* store.openSession)?.id ?? null,
              message: null,
              source: null,
              createdAt: now,
            });
          const change =
            changedFields(before, updated).length > 0
              ? yield* note(
                  status === before.status
                    ? "task.updated"
                    : status === "done"
                      ? "task.completed"
                      : "task.reopened",
                  updated.title,
                  { tasks: [{ before, after: updated }] },
                )
              : undefined;
          return { task: updated, noted: change };
        }),
      );
      yield* events.publish({ type: "task.upserted", task });
      yield* publishNote(noted);
      yield* kick;
      return task;
    });

    const deleteTask = Effect.fn("Coach.deleteTask")(function* (id: string) {
      const { removed, noted } = yield* transaction(
        Effect.gen(function* () {
          const rows = yield* deleteTaskRows(id);
          if (!rows[0]) return yield* noTask(id);
          const change = yield* note("task.deleted", rows[0].title, {
            tasks: rows.map((before) => ({ before, after: null })),
          });
          return { removed: rows, noted: change };
        }),
      );
      yield* Effect.forEach(removed, (task) =>
        events.publish({ type: "task.deleted", id: task.id }),
      );
      yield* publishNote(noted);
      yield* kick;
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
      const { timer, noted } = yield* transaction(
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
          const change = yield* note("timer.created", created.label, {
            timers: [{ before: null, after: created }],
          });
          return { timer: created, noted: change };
        }),
      );
      yield* events.publish({ type: "timer.upserted", timer });
      yield* publishNote(noted);
      yield* kick;
      return timer;
    });

    /**
     * Turning a timer on or changing its interval starts its countdown over. Turning it off also deals with its nudge,
     * which would otherwise be back when the timer is.
     */
    const changeTimer = Effect.fnUntraced(function* (
      before: CareTimer,
      body: UpdateTimerBody,
      now: number,
    ) {
      const after = { ...before, ...body };
      const restart =
        after.enabled !== before.enabled || after.intervalSeconds !== before.intervalSeconds;
      const timer = yield* store.updateTimer(before.id, {
        ...body,
        nextFireAt: restart ? yield* firstFire(after, now) : before.nextFireAt,
        updatedAt: now,
      });
      if (!timer) return undefined;
      const events: ServerEvent[] = [{ type: "timer.upserted", timer }];
      if (before.enabled && !timer.enabled) {
        const latest = yield* store.latestNudge(timer.id);
        const nudge = latest && (yield* store.dismissNudge(latest.id, now));
        if (nudge) events.push({ type: "nudge.dismissed", nudge });
      }
      return { timer, events };
    });

    const updateTimer = Effect.fn("Coach.updateTimer")(function* (
      id: string,
      body: UpdateTimerBody,
    ) {
      yield* checkInterval(body.intervalSeconds);
      const now = yield* Clock.currentTimeMillis;
      const { timer, changed, noted } = yield* transaction(
        Effect.gen(function* () {
          const before = yield* store.timer(id);
          const result = before && (yield* changeTimer(before, body, now));
          if (!result) return yield* noTimer(id);
          const { timer: updated, events: changed } = result;
          const change =
            changedFields(before, updated).length > 0
              ? yield* note("timer.updated", updated.label, {
                  timers: [{ before, after: updated }],
                })
              : undefined;
          return { timer: updated, changed, noted: change };
        }),
      );
      yield* Effect.forEach(changed, events.publish, { discard: true });
      yield* publishNote(noted);
      yield* kick;
      return timer;
    });

    const deleteTimer = Effect.fn("Coach.deleteTimer")(function* (id: string) {
      const noted = yield* transaction(
        Effect.gen(function* () {
          const before = yield* store.deleteTimer(id);
          if (!before) return yield* noTimer(id);
          return yield* note("timer.deleted", before.label, {
            timers: [{ before, after: null }],
          });
        }),
      );
      yield* events.publish({ type: "timer.deleted", id });
      yield* publishNote(noted);
      yield* kick;
    });

    /** The user has seen to a nudge; no other tab or later visit shows it again. */
    const dismissNudge = Effect.fn("Coach.dismissNudge")(function* (id: string) {
      const dismissed = yield* store.dismissNudge(id, yield* Clock.currentTimeMillis);
      if (dismissed) yield* events.publish({ type: "nudge.dismissed", nudge: dismissed });
      return dismissed ?? (yield* store.nudge(id)) ?? (yield* noNudge(id));
    });

    // ---------------------------------------------------------------------------------------------------------------
    // Sessions

    /** Starts every timer that is on. A session that is already running is returned as it is. */
    const startSession = Effect.fn("Coach.startSession")(function* () {
      const now = yield* Clock.currentTimeMillis;
      const { session, started, noted } = yield* transaction(
        Effect.gen(function* () {
          const open = yield* store.openSession;
          if (open?.status === "wrapping_up")
            return yield* refuse(
              "conflict",
              "The last session is still being wrapped up. Try again in a moment.",
            );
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
          if (decider && candidates(yield* store.tasks).length > 1)
            yield* store.claimNext(created.id, now);
          return {
            session: created,
            started: yield* setTimers(now),
            noted: yield* note("session.started", ""),
          };
        }),
      );
      if (!started) return session;
      yield* events.publish({ type: "session.updated", session });
      yield* publishTimers(started);
      yield* publishNote(noted);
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
      const stopped = yield* transaction(
        Effect.gen(function* () {
          const moved = yield* store.moveSession(session.id, "active", {
            status: "wrapping_up",
            // The host may have been down when the session ran out.
            endedAt: Math.min(now, session.maxEndsAt),
            endReason,
          });
          if (!moved) return undefined;
          return {
            session: moved,
            timers: yield* setTimers(now),
            noted: endReason === "user" ? yield* note("session.ended", "") : undefined,
          };
        }),
      );
      if (!stopped) return;
      yield* events.publish({ type: "session.updated", session: stopped.session });
      yield* publishTimers(stopped.timers);
      yield* publishNote(stopped.noted);
    });

    /** Ends the session and waits for the debrief, but not longer than `patience`; it is written either way. */
    const endSession = Effect.fn("Coach.endSession")(function* (patience: number = 25_000) {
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

    const readSnapshot = Effect.gen(function* (): Effect.fn.Return<Snapshot> {
      const session = (yield* store.latestSession) ?? null;
      return {
        protocol: PROTOCOL_VERSION,
        now: yield* Clock.currentTimeMillis,
        tasks: yield* store.tasks,
        timers: yield* store.timers,
        session,
        nudges: session ? yield* store.nudges(session.id) : [],
        hypes: yield* store.hypes(20),
        sizes: yield* store.sizes,
        timings: yield* store.timings,
        next: (session && (yield* store.next(session.id))) ?? null,
        budget: yield* meter.budget,
      };
    });

    /**
     * Hands over everything there is at one moment. `use` runs before anything can change again, so a client that is
     * sent the snapshot there gets every later change after it.
     */
    const withSnapshot = <A>(use: (snapshot: Snapshot) => A) =>
      store.transaction(Effect.map(readSnapshot, use)).pipe(Effect.withSpan("Coach.withSnapshot"));

    // Work that a previous process left behind, including one whose alarm was given up on.
    yield* setAlarm;

    return {
      wake,
      withSnapshot,
      snapshot: withSnapshot((snapshot) => snapshot),
      turns: store.turns,
      changes: (limit: number) =>
        Effect.map(store.changes(limit), (changes) => changes.map(toAgentChange)),
      undoChange,
      createTask,
      createTasks,
      splitNotes,
      breakDown,
      updateTask,
      deleteTask,
      createTimer,
      updateTimer,
      deleteTimer,
      dismissNudge,
      startSession,
      endSession,
    };
  }),
}) {
  /** The coach on any SQLite `SqlClient`; the host adds the model, the alarm and the event sink. */
  static readonly layer = Layer.effect(Coach, Coach.make).pipe(
    Layer.provide(Writer.layer),
    Layer.provide(Meter.layer),
    Layer.provideMerge(Store.layer),
  );
}
