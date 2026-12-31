import { describe, expect, it } from "bun:test";

import type { Urgency } from "@vitask/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { Agent, Coach, scriptedDecider, Store } from "../src/index.ts";
import { withCoach } from "./helpers.ts";

/** So that the coach does not ask for sizes too. */
const estimateMinutes = 5;

/** Waits until nothing is due: the model answers in real time, not in the test clock's. */
const settled = Effect.gen(function* () {
  const store = yield* Store;
  const tick = Effect.promise(() => new Promise<void>((done) => setTimeout(done, 1)));
  const now = yield* Clock.currentTimeMillis;
  while ((yield* store.dueTimings(now)).length > 0) yield* tick;
  yield* tick;
});

/** Finds each task as urgent as given, and the days in turn; null is a model that is down. */
function decider(urgency: Urgency, ...days: (string | null)[]) {
  const asked: unknown[] = [];
  const answer = scriptedDecider(
    (state, { due }): ReturnType<Parameters<typeof scriptedDecider>[0]> => {
      asked.push(state);
      if (!due)
        return {
          urgency: {
            type: "choice",
            choice: urgency,
            probabilities: { [urgency]: 0.9 },
            confidence: 0.9,
          },
          stuck: { type: "noul", noul: JSON.stringify(state).includes("Thesis") ? 0.9 : 0.4 },
          dated: { type: "noul", noul: days.length > 0 ? 0.9 : 0.1 },
        };
      const choice = days.shift();
      if (!choice) throw new Error("the model is down");
      return { due: { type: "choice", choice, probabilities: { [choice]: 0.9 }, confidence: 0.9 } };
    },
  );
  return { asked, decider: answer };
}

describe("when to do a task", () => {
  const plain = decider("someday");
  it(
    "is guessed for a new task and for a new text, but not for steps or other changes",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const task = yield* coach.createTask({ title: "Learn Spanish", estimateMinutes });
        yield* coach.createTask({ title: "Buy a book", estimateMinutes, parentId: task.id });
        yield* settled;
        const timing = { taskId: task.id, urgency: "someday" as const, dueOn: null, stuck: false };
        expect(probe.of("task.timed").map((event) => event.timing)).toEqual([timing]);
        expect((yield* coach.snapshot).timings).toEqual([timing]);
        expect((yield* coach.turns(1))[0]).toMatchObject({ trigger: "timing", outcome: "ok" });

        yield* coach.updateTask(task.id, { urgency: "now", estimateMinutes: 10 });
        yield* settled;
        expect(plain.asked).toEqual([{ title: "Learn Spanish" }]);
        yield* coach.updateTask(task.id, { notes: "for the trip" });
        yield* settled;
        expect(plain.asked).toHaveLength(2);
        yield* coach.deleteTask(task.id);
        expect((yield* coach.snapshot).timings).toEqual([]);
      }),
      { decider: plain.decider },
    ),
  );

  const near = decider("soon", "2026-01-09");
  it(
    "is the day that the task names",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        yield* coach.createTask({ title: "Pay rent on Friday", estimateMinutes });
        yield* settled;
        yield* TestClock.adjust("30 days");
        yield* settled;
        expect((yield* coach.snapshot).timings).toMatchObject([{ dueOn: "2026-01-09" }]);
        expect(near.asked).toHaveLength(2);
      }),
      { decider: near.decider },
    ),
  );

  const far = decider("soon", "2026-03", null, "2026-03-05");
  it(
    "is looked for again when a far-off day comes near, also after the model was down",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        yield* coach.createTask({ title: "Dentist on 5 March", estimateMinutes });
        yield* settled;
        yield* TestClock.adjust("50 days");
        yield* settled;
        expect(far.asked).toHaveLength(2);
        expect((yield* coach.snapshot).timings).toMatchObject([{ urgency: "soon", dueOn: null }]);
        yield* TestClock.adjust("3 days");
        yield* settled;
        expect(far.asked).toHaveLength(4);
        expect((yield* coach.snapshot).timings).toMatchObject([{ urgency: "soon", dueOn: null }]);
        yield* TestClock.adjust("1 day");
        yield* settled;
        // It is told when the words were written.
        expect(far.asked.at(-1)).toEqual({
          title: "Dentist on 5 March",
          written: "Monday 5 January",
        });
        expect((yield* coach.snapshot).timings).toMatchObject([{ dueOn: "2026-03-05" }]);
      }),
      { decider: far.decider },
    ),
  );

  const down = decider("soon", null);
  it(
    "is not guessed again when the first guess failed",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        yield* coach.createTask({ title: "Pay rent on Friday", estimateMinutes });
        yield* settled;
        yield* TestClock.adjust("3 days");
        yield* settled;
        expect(down.asked).toHaveLength(2);
        expect(probe.of("task.timed")).toEqual([]);
      }),
      { decider: down.decider },
    ),
  );

  const undone = decider("now");
  it(
    "is guessed again when an agent's change to the text is undone",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        const task = yield* coach.createTask({ title: "Fix the leak", estimateMinutes });
        yield* coach
          .updateTask(task.id, { title: "Fix a leak" })
          .pipe(Effect.provideService(Agent, { name: "Claude" }));
        yield* settled;
        const [change] = yield* coach.changes(1);
        yield* coach.undoChange(change!.id);
        yield* settled;
        expect(
          undone.asked
            .filter((state) => typeof state === "object" && state && "title" in state)
            .at(-1),
        ).toEqual({ title: "Fix the leak" });
        expect((yield* coach.snapshot).timings).toMatchObject([{ urgency: "now" }]);
      }),
      { decider: undone.decider },
    ),
  );

  const vague = decider("soon");
  it(
    "says when a task is hard to begin, and the coach then adds its first steps on request",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const { id } = yield* coach.createTask({ title: "Thesis", estimateMinutes });
        yield* settled;
        expect((yield* coach.snapshot).timings).toMatchObject([{ stuck: true }]);
        probe.answers.push("- Open a document\n- Write a title\n- c\n- d\n- e");
        expect(yield* coach.breakDown(id)).toBe(4);
        const steps = (yield* coach.snapshot).tasks.filter((task) => task.parentId === id);
        expect(steps[0]?.title).toBe("Open a document");
        const [change] = yield* coach.changes(1);
        expect(change).toMatchObject({ agentName: "Coach", undoable: true });
        // It has steps now.
        expect(yield* coach.breakDown(id)).toBe(0);
        expect(probe.questions).toHaveLength(1);

        yield* coach.undoChange(change!.id);
        probe.answers.push("I would rather not.");
        expect(yield* coach.breakDown(id)).toBe(0);
        expect((yield* coach.snapshot).tasks).toHaveLength(1);
        expect(yield* Effect.flip(coach.breakDown("gone"))).toMatchObject({
          error: { code: "not_found" },
        });
      }),
      { decider: vague.decider },
    ),
  );
});
