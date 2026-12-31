import { describe, expect, it } from "bun:test";

import { type AgentChange, LIMITS, type Snapshot } from "@vitask/protocol";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { Agent, Coach, DEFAULT_SETTINGS } from "../src/index.ts";
import { withCoach } from "./helpers.ts";

const asAgent = Effect.provideService(Agent, { name: "Claude" });

/** What a user sees of their tasks and timers, without the times the workspace keeps. */
const visible = ({ tasks, timers }: Snapshot) => ({
  tasks: tasks
    .map((task) => ({ ...task, updatedAt: 0 }))
    .toSorted((a, b) => a.id.localeCompare(b.id)),
  timers: timers
    .map((timer) => ({ ...timer, updatedAt: 0, nextFireAt: 0 }))
    .toSorted((a, b) => a.id.localeCompare(b.id)),
});

const latest = Effect.gen(function* () {
  const [change] = yield* (yield* Coach).changes(1);
  if (!change) throw new Error("nothing is logged");
  return change;
});

describe("the log of an agent's changes", () => {
  it(
    "holds what an agent did, and not what the user did",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const task = yield* coach.createTask({ title: "Mine" });
        yield* coach.updateTask(task.id, { notes: "by hand" });
        expect(yield* coach.changes(10)).toEqual([]);

        yield* asAgent(coach.updateTask(task.id, { title: "Ours", notes: "by hand" }));
        yield* asAgent(coach.updateTask(task.id, { title: "Ours" })); // changes nothing
        yield* asAgent(coach.updateTask(task.id, { status: "done" }));
        yield* asAgent(coach.updateTask(task.id, { status: "open" }));
        const changes = yield* coach.changes(10);
        expect(changes).toMatchObject([
          { action: "task.reopened", fields: ["status"] },
          { action: "task.completed", fields: ["status"] },
          { action: "task.updated", title: "Ours", fields: ["title"], agentName: "Claude" },
        ]);
        expect(probe.of("agent.change").map((e) => e.change)).toEqual(changes.toReversed());
      }),
    ),
  );

  it(
    "names the agent that starts or ends a session, which cannot be undone",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        yield* asAgent(coach.startSession());
        yield* asAgent(coach.startSession()); // already running
        yield* asAgent(coach.endSession());
        const changes = yield* coach.changes(10);
        expect(changes).toMatchObject([
          { action: "session.ended", undoable: false },
          { action: "session.started", undoable: false },
        ]);
        const refused = yield* Effect.flip(coach.undoChange(changes[0]!.id));
        expect(refused.error).toMatchObject({
          code: "conflict",
          message: "This cannot be undone.",
        });

        // A session that runs out ends by itself, whoever started it.
        yield* asAgent(coach.startSession());
        yield* TestClock.adjust(`${DEFAULT_SETTINGS.maxSessionMs} millis`);
        expect((yield* coach.snapshot).session?.status).not.toBe("active");
        expect(yield* latest).toMatchObject({ action: "session.started" });
      }),
    ),
  );
});

describe("undo", () => {
  const cases: Record<
    string,
    (coach: Coach["Service"], ids: Ids) => Effect.Effect<unknown, unknown>
  > = {
    "a new task": (coach) => coach.createTask({ title: "New" }),
    "several new tasks with steps": (coach, { task }) =>
      coach.createTasks([
        { title: "Trip", steps: [{ title: "Book" }, { title: "Pack", estimateMinutes: 20 }] },
        { title: "One more step", parentId: task },
      ]),
    "a changed task": (coach, { task }) =>
      coach.updateTask(task, { title: "Changed", estimateMinutes: null, notes: "x" }),
    "a finished task": (coach, { task }) => coach.updateTask(task, { status: "done" }),
    "a reopened task": (coach, { done }) => coach.updateTask(done, { status: "open" }),
    "a deleted task with steps": (coach, { task }) => coach.deleteTask(task),
    "a deleted step": (coach, { step }) => coach.deleteTask(step),
    "a new timer": (coach) => coach.createTimer({ label: "Stretch", intervalSeconds: 600 }),
    "a changed timer": (coach, { timer }) =>
      coach.updateTimer(timer, { enabled: false, intervalSeconds: 900, color: "#123456" }),
    "a deleted timer": (coach, { timer }) => coach.deleteTimer(timer),
  };
  type Ids = Record<"task" | "step" | "done" | "timer", string>;

  for (const [name, change] of Object.entries(cases))
    it(
      `takes back ${name}`,
      withCoach(
        Effect.fnUntraced(function* (probe) {
          const coach = yield* Coach;
          const [task, step] = yield* coach.createTasks([
            { title: "Report", estimateMinutes: 30, steps: [{ title: "Outline" }] },
          ]);
          const done = yield* coach.createTask({ title: "Done" });
          yield* coach.updateTask(done.id, { status: "done" });
          const timer = yield* coach.createTimer({ label: "Water", intervalSeconds: 1200 });
          yield* coach.startSession();
          yield* TestClock.adjust("1 minute");
          const before = visible(yield* coach.snapshot);

          yield* asAgent(
            change(coach, { task: task!.id, step: step!.id, done: done.id, timer: timer.id }),
          );
          expect(visible(yield* coach.snapshot)).not.toEqual(before);
          yield* TestClock.adjust("1 minute");
          const { id } = yield* latest;
          const undone: AgentChange = yield* coach.undoChange(id);

          const after = yield* coach.snapshot;
          expect(visible(after)).toEqual(before);
          expect(after.timers.every((one) => one.enabled === (one.nextFireAt !== null))).toBe(true);
          expect(undone).toMatchObject({ id, undoable: false, undoneAt: expect.any(Number) });
          expect(probe.of("agent.change").at(-1)?.change).toEqual(undone);
          expect(yield* latest).toEqual(undone);
          expect((yield* Effect.flip(coach.undoChange(id))).error).toMatchObject({
            code: "conflict",
            message: "This is already undone.",
          });
        }),
      ),
    );

  it(
    "keeps what the user changed next to it, and refuses to overwrite what they changed since",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        const task = yield* coach.createTask({ title: "Report" });
        yield* asAgent(coach.updateTask(task.id, { title: "Q3 report", estimateMinutes: 60 }));
        const { id } = yield* latest;

        yield* coach.updateTask(task.id, { notes: "mine", estimateMinutes: 90 });
        const refused = yield* Effect.flip(coach.undoChange(id));
        expect(refused.error.code).toBe("conflict");
        expect((yield* coach.snapshot).tasks).toMatchObject([
          { title: "Q3 report", estimateMinutes: 90, notes: "mine" },
        ]);

        yield* coach.updateTask(task.id, { estimateMinutes: 60 });
        yield* coach.undoChange(id);
        expect((yield* coach.snapshot).tasks).toMatchObject([
          { title: "Report", estimateMinutes: null, notes: "mine" },
        ]);
      }),
    ),
  );

  it(
    "refuses as a whole when one of several new tasks was used since",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        const [first] = yield* asAgent(coach.createTasks([{ title: "One" }, { title: "Two" }]));
        yield* coach.createTask({ title: "My step", parentId: first!.id });
        const refused = yield* Effect.flip(coach.undoChange((yield* latest).id));
        expect(refused.error.message).toContain('"One" was changed');
        expect((yield* coach.snapshot).tasks).toHaveLength(3);
      }),
    ),
  );

  it(
    "does not give a task more steps than it may have",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        const steps = Array.from({ length: LIMITS.stepsPerTask }, (_, i) => ({ title: `S${i}` }));
        const [task, step] = yield* coach.createTasks([{ title: "T", steps }]);
        yield* asAgent(coach.deleteTask(step!.id));
        const { id } = yield* latest;
        yield* coach.createTask({ title: "Another", parentId: task!.id });
        expect((yield* Effect.flip(coach.undoChange(id))).error.code).toBe("conflict");

        yield* asAgent(coach.deleteTask(task!.id));
        yield* coach.undoChange((yield* latest).id);
        expect((yield* coach.snapshot).tasks).toHaveLength(1 + LIMITS.stepsPerTask);
      }),
    ),
  );

  it(
    "takes back the cheer for a task that was not finished, and saves it for when it is",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const task = yield* coach.createTask({ title: "Report" });
        yield* asAgent(coach.updateTask(task.id, { status: "done" }));
        yield* coach.undoChange((yield* latest).id); // while the model is writing
        yield* TestClock.adjust("5 seconds");
        expect(probe.of("hype")).toEqual([]);

        yield* coach.updateTask(task.id, { status: "done" });
        yield* TestClock.adjust("5 seconds");
        expect(probe.of("hype")).toHaveLength(1);

        // A later change of an agent does not touch the cheer the user got.
        yield* coach.updateTask(task.id, { status: "open" });
        yield* asAgent(coach.updateTask(task.id, { status: "done" }));
        yield* coach.undoChange((yield* latest).id);
        expect((yield* coach.snapshot).hypes).toHaveLength(1);
      }),
      { modelSeconds: 2 },
    ),
  );

  it(
    "does not bring back a step of a task that is gone",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        const [task, step] = yield* coach.createTasks([{ title: "T", steps: [{ title: "S" }] }]);
        yield* asAgent(coach.deleteTask(step!.id));
        const { id } = yield* latest;
        yield* coach.deleteTask(task!.id);
        expect((yield* Effect.flip(coach.undoChange(id))).error.code).toBe("conflict");
        expect((yield* coach.snapshot).tasks).toEqual([]);
        expect((yield* Effect.flip(coach.undoChange("change_x"))).error.code).toBe("not_found");
      }),
    ),
  );
});

describe("adding several tasks", () => {
  it(
    "adds all of them or none",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const refused = yield* Effect.flip(
          asAgent(coach.createTasks([{ title: "Fine" }, { title: "Lost", parentId: "task_x" }])),
        );
        expect(refused.error.code).toBe("not_found");
        expect((yield* coach.snapshot).tasks).toEqual([]);
        expect(yield* coach.changes(10)).toEqual([]);
        expect(probe.events).toEqual([]);
      }),
    ),
  );
});
