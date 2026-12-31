import { describe, expect, it } from "bun:test";

import * as Effect from "effect/Effect";

import { Coach, type Decider, scriptedDecider, Store } from "../src/index.ts";
import { withCoach } from "./helpers.ts";

/** Waits until the coach has picked a task or given up: the model answers in real time, not in the test clock's. */
const settled = Effect.gen(function* () {
  const store = yield* Store;
  const tick = Effect.promise(() => new Promise<void>((done) => setTimeout(done, 1)));
  while (yield* store.undecidedNext) yield* tick;
  yield* tick;
});

/** Picks the second task; records the options it had. */
function picker(confidence: number) {
  const asked: unknown[] = [];
  const decider: Decider = scriptedDecider((_state, { next }) => {
    if (next?.type !== "choice") throw new Error("not a choice");
    asked.push(next.criteria);
    return {
      next: { type: "choice", choice: "task2", probabilities: { task2: confidence }, confidence },
    };
  });
  return { asked, decider };
}

/** So that the coach does not ask for sizes too. */
const estimateMinutes = 5;

const addTasks = Effect.gen(function* () {
  const coach = yield* Coach;
  const [photos, tax] = yield* coach
    .createTasks([
      {
        title: "Sort photos",
        estimateMinutes,
        steps: [{ title: "Find the box", estimateMinutes }],
      },
      { title: "Tax form", estimateMinutes, notes: "due today" },
      { title: "Learn Spanish", estimateMinutes },
    ])
    .pipe(Effect.map((tasks) => tasks.filter((task) => task.parentId === null)));
  if (!photos || !tax) throw new Error("no tasks");
  return { photos, tax };
});

describe("the task to start a session with", () => {
  const sure = picker(0.95);
  it(
    "is suggested once when a session starts",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const { tax } = yield* addTasks;
        const session = yield* coach.startSession();
        yield* coach.startSession();
        yield* settled;
        const next = { sessionId: session.id, taskId: tax.id };
        expect(sure.asked).toEqual([
          { task1: "Sort photos", task2: "Tax form (due today)", task3: "Learn Spanish" },
        ]);
        expect(probe.of("task.suggested").map((event) => event.next)).toEqual([next]);
        expect((yield* coach.snapshot).next).toEqual(next);
      }),
      { decider: sure.decider },
    ),
  );

  const unsure = picker(0.8);
  it(
    "is not suggested when none stands out, nor is the model asked again",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        yield* addTasks;
        yield* coach.startSession();
        yield* settled;
        yield* coach.wake;
        expect(unsure.asked).toHaveLength(1);
        expect(probe.of("task.suggested")).toEqual([]);
        expect((yield* coach.snapshot).next).toBeNull();
      }),
      { decider: unsure.decider },
    ),
  );

  const late = picker(0.95);
  const signal = () => {
    let give = () => {};
    const given = new Promise<void>((done) => {
      give = done;
    });
    return { give, given };
  };
  const asked = signal();
  const answer = signal();
  const slow: Decider = {
    ...late.decider,
    decide: (state, questions) =>
      Effect.andThen(
        Effect.promise(() => {
          asked.give();
          return answer.given;
        }),
        late.decider.decide(state, questions),
      ),
  };
  it(
    "is dropped when it was finished while the model was choosing",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const { tax } = yield* addTasks;
        yield* coach.startSession();
        yield* Effect.promise(() => asked.given);
        yield* coach.updateTask(tax.id, { status: "done" });
        answer.give();
        yield* settled;
        expect(late.asked).toHaveLength(1);
        expect(probe.of("task.suggested")).toEqual([]);
      }),
      { decider: slow },
    ),
  );

  const single = picker(0.95);
  it(
    "is not asked about when there is nothing to choose from",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        yield* coach.createTask({ title: "Only one", estimateMinutes });
        yield* coach.startSession();
        yield* settled;
        expect(single.asked).toEqual([]);
      }),
      { decider: single.decider },
    ),
  );
});
