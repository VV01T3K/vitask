import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import {
  Alarm,
  BudgetRefused,
  Coach,
  DEFAULT_SETTINGS,
  ModelError,
  scripted,
  Store,
} from "../src/index.ts";
import { HYPE_SYSTEM, hypePrompt } from "../src/prompts.ts";
import { layerDeadAlarm, layerTest, Probe, run, START, withCoach } from "./helpers.ts";

const MINUTE = 60_000;

describe("tasks and hype", () => {
  it(
    "celebrates a completed task once",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const task = yield* coach.createTask({ title: "Inbox zero" });
        yield* coach.updateTask(task.id, { status: "done" });
        yield* coach.updateTask(task.id, { status: "open" });
        yield* coach.updateTask(task.id, { status: "done" });
        yield* TestClock.adjust("1 second");
        expect(probe.of("hype").map((e) => e.hype)).toMatchObject([
          { taskId: task.id, message: "Hype: nailed it.", source: "ai" },
        ]);
        expect(probe.questions).toHaveLength(1);
      }),
    ),
  );

  it(
    "creates a task under the client's id, once",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const first = yield* coach.createTask({ id: "task_client123", title: "Mine" });
        const retry = yield* coach.createTask({ id: "task_client123", title: "Mine" });
        expect(first.id).toBe("task_client123");
        expect(retry).toEqual(first);
        expect((yield* coach.snapshot).tasks).toHaveLength(1);
        expect(probe.of("task.upserted")).toHaveLength(1);
      }),
    ),
  );

  it(
    "keeps steps one level deep and removes them with their task",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const parent = yield* coach.createTask({ title: "Parent" });
        const step = yield* coach.createTask({ title: "Step", parentId: parent.id });
        const deeper = yield* Effect.flip(coach.createTask({ title: "No", parentId: step.id }));
        expect(deeper.error.code).toBe("limit_reached");
        const orphan = yield* Effect.flip(coach.createTask({ title: "No", parentId: "task_x" }));
        expect(orphan.error.code).toBe("not_found");
        yield* coach.deleteTask(parent.id);
        expect((yield* coach.snapshot).tasks).toEqual([]);
        expect(
          probe
            .of("task.deleted")
            .map((e) => e.id)
            .sort(),
        ).toEqual([parent.id, step.id].sort());
        expect((yield* Effect.flip(coach.deleteTask(parent.id))).error.code).toBe("not_found");
      }),
    ),
  );
});

describe("the model", () => {
  it(
    "is not asked once the day's budget is spent, and is again the next day",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        const finish = Effect.fnUntraced(function* (title: string) {
          const task = yield* coach.createTask({ title });
          yield* coach.updateTask(task.id, { status: "done" });
          yield* TestClock.adjust("1 second");
          return (yield* coach.snapshot).hypes.at(-1);
        });
        expect((yield* finish("First"))?.source).toBe("ai");
        expect(yield* finish("Small win")).toMatchObject({
          source: "fallback",
          message: 'Task cleared: "Small win". Momentum secured.',
        });
        const [latest, earlier] = yield* coach.turns(5);
        expect(latest).toMatchObject({ outcome: "budget_exhausted", inputTokens: 0 });
        expect((yield* coach.snapshot).budget.tokensUsedToday).toBe(
          earlier!.inputTokens + earlier!.outputTokens,
        );
        yield* TestClock.adjust("1 day");
        expect((yield* finish("Fresh start"))?.source).toBe("ai");
      }),
      // Room for one request at its longest, not for one more.
      { settings: { dailyTokenBudget: `${HYPE_SYSTEM}${hypePrompt("Fresh start")}`.length + 600 } },
    ),
  );

  it(
    "counts the requests under way against the budget, not only the answered ones",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        for (const title of ["A", "B", "C", "D", "E"]) {
          const task = yield* coach.createTask({ title });
          yield* coach.updateTask(task.id, { status: "done" });
        }
        yield* TestClock.adjust("5 seconds");
        expect(probe.questions).toHaveLength(2);
        const { hypes } = yield* coach.snapshot;
        expect(hypes.filter((hype) => hype.source === "fallback")).toHaveLength(3);
      }),
      { modelSeconds: 2, settings: { dailyTokenBudget: 3_200 } },
    ),
  );

  it("keeps to the budget shared by all workspaces, and gives back what a request did not use", () => {
    let left = 3_200;
    return withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const finish = Effect.fnUntraced(function* (title: string) {
          const task = yield* coach.createTask({ title });
          yield* coach.updateTask(task.id, { status: "done" });
          yield* TestClock.adjust("1 second");
          return (yield* coach.turns(1))[0]!;
        });
        const first = yield* finish("First");
        expect(left).toBe(3_200 - first.inputTokens - first.outputTokens);
        const before = left;
        probe.answers.push(new ModelError({ message: "refused" }));
        yield* finish("Refused");
        expect(left).toBe(before);
        left = 100; // other workspaces spent it
        expect(yield* finish("Late")).toMatchObject({
          outcome: "budget_exhausted",
          error: "Spent.",
        });
        expect(probe.questions).toHaveLength(2);
        expect((yield* coach.snapshot).hypes.at(-1)?.source).toBe("fallback");
      }),
      {
        shared: {
          reserve: (tokens) =>
            Effect.suspend(() => {
              if (left < tokens) return Effect.fail(new BudgetRefused({ message: "Spent." }));
              left -= tokens;
              return Effect.succeed({
                giveBack: (unused: number) => Effect.sync(() => void (left += unused)),
              });
            }),
        },
      },
    )();
  });

  it(
    "falls back on an error, and hides the deployer's account from visitors",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        probe.answers.push(new ModelError({ message: "refused in organization" }));
        const task = yield* coach.createTask({ title: "Refused" });
        yield* coach.updateTask(task.id, { status: "done" });
        yield* TestClock.adjust("1 second");
        expect((yield* coach.snapshot).hypes[0]?.source).toBe("fallback");
        expect((yield* coach.turns(1))[0]).toMatchObject({
          trigger: "hype",
          runId: `hype:${task.id}`,
          outcome: "error",
          error: "refused in organization",
        });
      }),
    ),
  );

  it(
    "is the next in the list when the first refuses or says nothing",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        probe.answers.push(new ModelError({ message: "quota used up" }), "  ");
        for (const title of ["Refused", "Silent", "Answered"]) {
          const task = yield* coach.createTask({ title });
          yield* coach.updateTask(task.id, { status: "done" });
          yield* TestClock.adjust("1 second");
        }
        expect((yield* coach.snapshot).hypes).toMatchObject([
          { message: "From the second.", source: "ai" },
          { message: "From the second.", source: "ai" },
          { message: "Hype: nailed it.", source: "ai" },
        ]);
        const turns = (yield* coach.turns(10)).toReversed();
        expect(turns.map((turn) => [turn.model, turn.outcome])).toEqual([
          ["scripted", "error"],
          ["second", "ok"],
          ["scripted", "ok"],
          ["second", "ok"],
          ["scripted", "ok"],
        ]);
      }),
      { next: [scripted(() => "From the second.", "second")] },
    ),
  );

  it(
    "falls back when it takes too long, or says nothing",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const task = yield* coach.createTask({ title: "Slow" });
        yield* coach.updateTask(task.id, { status: "done" });
        yield* TestClock.adjust("4 seconds");
        expect(probe.of("hype")).toHaveLength(0);
        yield* TestClock.adjust("2 seconds");
        expect(probe.of("hype")[0]?.hype.source).toBe("fallback");
        expect((yield* coach.turns(1))[0]).toMatchObject({ outcome: "error", latencyMs: 5_000 });
      }),
      { modelSeconds: 30, settings: { modelTimeoutMs: 5_000 } },
    ),
  );

  it(
    "has its quotes and dashes cleaned up",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        probe.answers.push('"Done — and dusted - nice."', "   ");
        for (const title of ["A", "B"]) {
          const task = yield* coach.createTask({ title });
          yield* coach.updateTask(task.id, { status: "done" });
          yield* TestClock.adjust("1 second");
        }
        expect((yield* coach.snapshot).hypes).toMatchObject([
          { message: "Done, and dusted, nice.", source: "ai" },
          { source: "fallback" },
        ]);
      }),
    ),
  );
});

describe("care timers", () => {
  it(
    "start with two defaults that only run during a session",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const { timers } = yield* coach.snapshot;
        expect(timers.map((t) => t.label)).toEqual(["Hydration", "Eye Rest (20-20-20)"]);
        expect(timers.every((t) => t.nextFireAt === null)).toBe(true);
        yield* TestClock.adjust("3 hours");
        expect(probe.of("nudge")).toEqual([]);
      }),
    ),
  );

  it(
    "nudge on time, again and again",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        yield* coach.startSession();
        yield* TestClock.adjust("61 minutes");
        const fired = probe.of("nudge").map((e) => [e.nudge.timerLabel, e.nudge.firedAt - START]);
        expect(fired).toEqual([
          ["Eye Rest (20-20-20)", 20 * MINUTE],
          ["Eye Rest (20-20-20)", 40 * MINUTE],
          ["Hydration", 60 * MINUTE],
          ["Eye Rest (20-20-20)", 60 * MINUTE],
        ]);
        const timers = (yield* coach.snapshot).timers;
        expect(timers.map((t) => t.nextFireAt! - START)).toEqual([120 * MINUTE, 80 * MINUTE]);
      }),
    ),
  );

  it(
    "start over when switched on or given another interval, and not when renamed",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        yield* coach.startSession();
        const id = "timer_hydration";
        yield* TestClock.adjust("10 minutes");
        const renamed = yield* coach.updateTimer(id, { label: "Water", enabled: true });
        expect(renamed.nextFireAt).toBe(START + 60 * MINUTE);
        expect((yield* coach.updateTimer(id, { enabled: false })).nextFireAt).toBeNull();
        expect((yield* coach.updateTimer(id, { enabled: true })).nextFireAt).toBe(
          START + 70 * MINUTE,
        );
        expect((yield* coach.updateTimer(id, { intervalSeconds: 60 })).nextFireAt).toBe(
          START + 11 * MINUTE,
        );
      }),
    ),
  );

  it(
    "a nudge waits until it is dismissed or its timer is paused",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        yield* coach.startSession();
        yield* TestClock.adjust("60 minutes");
        const waiting = Effect.map(coach.snapshot, ({ nudges }) =>
          nudges.filter((nudge) => nudge.dismissedAt === null).map((nudge) => nudge.timerId),
        );
        expect(yield* waiting).toHaveLength(4);
        const water = (yield* coach.snapshot).nudges.find(
          (nudge) => nudge.timerId === "timer_hydration",
        )!;
        const dismissed = yield* coach.dismissNudge(water.id);
        expect(dismissed).toEqual({ ...water, dismissedAt: START + 60 * MINUTE });
        yield* TestClock.adjust("1 minute");
        // From another tab, a little later.
        expect(yield* coach.dismissNudge(water.id)).toEqual(dismissed);
        expect(probe.of("nudge.dismissed")).toHaveLength(1);
        expect((yield* Effect.flip(coach.dismissNudge("nope"))).error.code).toBe("not_found");

        const eyes = (yield* waiting)[0]!;
        yield* coach.updateTimer(eyes, { enabled: false });
        const { nudge } = probe.of("nudge.dismissed")[1]!;
        expect([nudge.timerId, nudge.firedAt]).toEqual([eyes, START + 60 * MINUTE]);
      }),
    ),
  );

  it(
    "send no nudge if switched off while the model was writing it",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        yield* coach.startSession();
        yield* TestClock.adjust(20 * MINUTE + 5_000);
        expect(probe.questions).toHaveLength(1);
        yield* coach.updateTimer("timer_eye_rest", { enabled: false });
        yield* TestClock.adjust("10 seconds");
        expect(probe.of("nudge")).toEqual([]);
      }),
      { modelSeconds: 10 },
    ),
  );

  it(
    "send no nudge once the session has reached its maximum",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        yield* coach.startSession();
        yield* TestClock.adjust(25 * MINUTE);
        expect(probe.of("nudge")).toEqual([]);
        expect((yield* coach.snapshot).session).toMatchObject({
          status: "ended",
          endedAt: START + 20 * MINUTE + 5_000,
        });
      }),
      { modelSeconds: 10, settings: { maxSessionMs: 20 * MINUTE + 5_000 } },
    ),
  );

  it(
    "refuse an interval below the minimum",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        const refused = yield* Effect.flip(
          coach.createTimer({ label: "Too fast", intervalSeconds: 5 }),
        );
        expect(refused.error.code).toBe("bad_request");
      }),
    ),
  );
});

describe("sessions", () => {
  it(
    "wrap up from real history",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const session = yield* coach.startSession();
        expect(yield* coach.startSession()).toEqual(session);
        const task = yield* coach.createTask({ title: "Refactor billing" });
        yield* coach.createTask({ title: "Plan the offsite" });
        yield* coach.updateTask(task.id, { status: "done" });
        yield* TestClock.adjust("25 minutes");

        expect(yield* coach.endSession()).toMatchObject({
          id: session.id,
          status: "ended",
          endReason: "user",
          debrief: "Debrief: a calm, solid session.",
          debriefSource: "ai",
        });
        expect((yield* coach.snapshot).timers.every((t) => t.nextFireAt === null)).toBe(true);
        const prompt = probe.questions.at(-1)!.prompt;
        expect(prompt).toContain('"focusMinutes":25');
        expect(prompt).toContain('"completedTasks":["Refactor billing"]');
        expect(prompt).toContain('"openTasks":["Plan the offsite"]');
        expect(prompt).toContain('"breaks":["Eye Rest (20-20-20)"]');
        expect(probe.of("session.updated").map((e) => e.session.status)).toEqual([
          "active",
          "wrapping_up",
          "ended",
        ]);
        expect((yield* Effect.flip(coach.endSession())).error.code).toBe("no_active_session");
      }),
    ),
  );

  it(
    "end by themselves at the maximum length",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        yield* coach.startSession();
        yield* TestClock.adjust(10 * MINUTE + 1_000);
        const { session } = yield* coach.snapshot;
        expect(session).toMatchObject({ status: "ended", endReason: "max_length" });
        expect(session?.debrief).toBeTruthy();
      }),
      { settings: { maxSessionMs: 10 * MINUTE } },
    ),
  );

  it(
    "give the user an answer before a slow debrief is done, and still write it",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        yield* coach.startSession();
        const ending = yield* Effect.forkChild(coach.endSession(3_000));
        while (probe.questions.length === 0) yield* TestClock.adjust(0); // until it is under way
        yield* TestClock.adjust("3 seconds");
        expect((yield* Fiber.join(ending)).status).toBe("wrapping_up");
        expect((yield* Effect.flip(coach.startSession())).error.code).toBe("conflict");
        yield* TestClock.adjust("7 seconds");
        expect((yield* coach.snapshot).session?.status).toBe("ended");
        expect((yield* coach.startSession()).status).toBe("active");
      }),
      { modelSeconds: 10 },
    ),
  );
});

describe("after a crash", () => {
  /** Opens the workspace in `filename` with an alarm that does nothing, and closes it again: a process that dies. */
  const life = <A, E>(
    filename: string,
    body: (
      coach: Coach["Service"],
      probe: Probe,
      alarms: (number | null)[],
    ) => Effect.Effect<A, E, Store>,
    modelSeconds = 0,
  ) => {
    const probe = new Probe();
    const alarms: (number | null)[] = [];
    return Effect.flatMap(Coach, (coach) => body(coach, probe, alarms)).pipe(
      Effect.provide(
        layerTest(probe, { filename, modelSeconds }).pipe(Layer.provide(layerDeadAlarm(alarms))),
      ),
    );
  };
  const withFile = (body: (filename: string) => Effect.Effect<void, unknown>) => async () => {
    const dir = mkdtempSync(join(tmpdir(), "vitask-coach-"));
    try {
      await run(body(join(dir, "workspace.db")));
    } finally {
      rmSync(dir, { recursive: true });
    }
  };

  it(
    "in the middle of a model call, the next process writes the text once",
    withFile((filename) =>
      Effect.gen(function* () {
        yield* life(
          filename,
          Effect.fnUntraced(function* (coach, probe, alarms) {
            const task = yield* coach.createTask({ title: "Survivor" });
            yield* coach.updateTask(task.id, { status: "done" });
            expect(probe.questions).toHaveLength(1);
            // The alarm is set to now, so the host will try again.
            expect(alarms.at(-1)).toBe(START);
          }),
          10,
        );
        yield* life(
          filename,
          Effect.fnUntraced(function* (coach, probe, alarms) {
            expect(alarms).toEqual([START]);
            yield* coach.wake;
            yield* coach.wake;
            expect(probe.of("hype")).toHaveLength(1);
            expect(alarms.at(-1)).toBeNull();
          }),
        );
      }),
    ),
  );

  it(
    "missed nudges are not sent in a burst",
    withFile((filename) =>
      Effect.gen(function* () {
        yield* life(filename, (coach) => coach.startSession());
        yield* TestClock.adjust("90 minutes");
        yield* life(
          filename,
          Effect.fnUntraced(function* (coach, probe, alarms) {
            yield* coach.wake;
            expect(probe.of("nudge").map((e) => e.nudge.firedAt - START)).toEqual([
              60 * MINUTE,
              20 * MINUTE,
            ]);
            // A full interval of the shorter timer, not one of the fires it missed.
            expect(alarms.at(-1)).toBe(START + 110 * MINUTE);
          }),
        );
      }),
    ),
  );

  it(
    "a session that ran out meanwhile ends when it should have",
    withFile((filename) =>
      Effect.gen(function* () {
        yield* life(filename, (coach) => coach.startSession());
        yield* TestClock.adjust("1 day");
        yield* life(
          filename,
          Effect.fnUntraced(function* (coach, probe) {
            yield* coach.wake;
            const { session } = yield* coach.snapshot;
            expect(session).toMatchObject({
              status: "ended",
              endReason: "max_length",
              endedAt: START + DEFAULT_SETTINGS.maxSessionMs,
            });
            expect(probe.questions.at(-1)!.prompt).toContain('"focusMinutes":240');
            expect(probe.of("nudge")).toEqual([]);
          }),
        );
      }),
    ),
  );

  it("nothing is owed without an alarm: a change that cannot set it is not made", () => {
    let broken = false;
    const alarm = Layer.succeed(Alarm, {
      set: () => Effect.suspend(() => (broken ? Effect.die("no alarm") : Effect.void)),
    });
    return run(
      Effect.gen(function* () {
        const coach = yield* Coach;
        const task = yield* coach.createTask({ title: "Owed" });
        broken = true;
        expect((yield* Effect.exit(coach.updateTask(task.id, { status: "done" })))._tag).toBe(
          "Failure",
        );
        expect((yield* Effect.exit(coach.startSession()))._tag).toBe("Failure");
        expect(yield* coach.snapshot).toMatchObject({
          tasks: [{ status: "open" }],
          hypes: [],
          session: null,
        });
      }).pipe(Effect.provide(layerTest(new Probe()).pipe(Layer.provide(alarm)))),
    );
  });
});

describe("history", () => {
  it(
    "keeps the last sessions and turns, and what the day's budget is counted from",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        const store = yield* Store;
        const first = yield* coach.startSession();
        yield* TestClock.adjust("20 minutes");
        yield* coach.endSession();
        expect(yield* store.nudges(first.id)).toHaveLength(1);
        const turn = (yield* coach.turns(1))[0]!;
        const midnight = START - 9 * 60 * MINUTE;
        const add = (count: number, change: { at: number; inputTokens: number }) =>
          Effect.forEach(Array.from({ length: count }), () =>
            store.insertTurn(
              { ...turn, id: crypto.randomUUID(), outputTokens: 0, ...change },
              midnight,
            ),
          );
        yield* add(150, { at: midnight - 1, inputTokens: 5 });
        yield* add(100, { at: midnight, inputTokens: 7 });
        yield* add(1_200, { at: midnight, inputTokens: 0 });
        // The two of the session and the hundred that cost something today, next to the last thousand.
        expect(yield* coach.turns(2_000)).toHaveLength(1_102);
        expect(yield* store.tokensSince(midnight)).toBeGreaterThan(700);

        for (let i = 0; i < 100; i++) {
          yield* coach.startSession();
          yield* coach.endSession();
        }
        expect(yield* store.session(first.id)).toBeUndefined();
        expect(yield* store.nudges(first.id)).toEqual([]);
      }),
    ),
  );

  it(
    "keeps the hypes of tasks that exist, and those of the last ones deleted",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        const store = yield* Store;
        const finish = Effect.fnUntraced(function* (title: string) {
          const { id } = yield* coach.createTask({ title });
          yield* coach.updateTask(id, { status: "done" });
          yield* TestClock.adjust("1 second");
          return id;
        });
        const kept = yield* finish("Kept");
        const old = yield* finish("Old");
        yield* coach.deleteTask(old);
        for (let i = 0; i < 201; i++) yield* coach.deleteTask(yield* finish(`Task ${i}`));
        expect(yield* store.hype(kept)).toBeDefined();
        expect(yield* store.hype(old)).toBeUndefined();
        expect(yield* store.hypes(500)).toHaveLength(202);
      }),
    ),
  );
});
