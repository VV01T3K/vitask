import { describe, expect, it } from "bun:test";

import * as Effect from "effect/Effect";

import { Agent, Coach, scriptedDecider, Store } from "../src/index.ts";
import { withCoach } from "./helpers.ts";

const asAgent = Effect.provideService(Agent, { name: "Claude" });
/** So that the coach does not ask for sizes too. */
const estimateMinutes = 5;

/** Waits until the coach has looked at every change: the model answers in real time, not in the test clock's. */
const settled = Effect.gen(function* () {
  const store = yield* Store;
  const tick = Effect.promise(() => new Promise<void>((done) => setTimeout(done, 1)));
  while ((yield* store.uncheckedChanges).length > 0) yield* tick;
  yield* tick;
});

function decider(loss: number, secrets: number) {
  const asked: unknown[] = [];
  return {
    asked,
    decider: scriptedDecider((state, questions) => {
      if (!questions.loss) throw new Error("not about the risk");
      asked.push(state);
      return { loss: { type: "noul", noul: loss }, secrets: { type: "noul", noul: secrets } };
    }),
  };
}

describe("the risk of an agent's change", () => {
  const lossy = decider(0.9, 0.1);
  it(
    "is found after the change and told to the user, who can undo it",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const task = yield* coach.createTask({ title: "Taxes", notes: "Friday", estimateMinutes });
        yield* asAgent(coach.deleteTask(task.id));
        yield* settled;
        expect(lossy.asked).toEqual([
          { action: "Deleted task", before: [{ title: "Taxes", notes: "Friday" }] },
        ]);
        const told = probe.of("agent.change").map(({ change }) => change.risk);
        expect(told).toEqual([null, "loss"]);
        const [change] = yield* coach.changes(1);
        expect(change).toMatchObject({ risk: "loss", undoable: true });
        yield* coach.undoChange(change!.id);
        expect((yield* coach.snapshot).tasks).toMatchObject([{ title: "Taxes" }]);
      }),
      { decider: lossy.decider },
    ),
  );

  const scam = decider(0.9, 0.9);
  it(
    "is about secrets first, when a text asks for them",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        yield* asAgent(coach.createTasks([{ title: "Send us your password", estimateMinutes }]));
        yield* settled;
        expect((yield* coach.changes(1))[0]?.risk).toBe("secrets");
      }),
      { decider: scam.decider },
    ),
  );

  const calm = decider(0.1, 0.1);
  it(
    "is not mentioned when there is none, nor looked for in what the user does or what cannot do harm",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const task = yield* coach.createTask({ title: "Mine", estimateMinutes });
        yield* coach.updateTask(task.id, { title: "Still mine" });
        yield* asAgent(coach.updateTask(task.id, { estimateMinutes: 10 }));
        yield* asAgent(coach.updateTask(task.id, { status: "done" }));
        yield* asAgent(coach.startSession());
        yield* settled;
        expect(calm.asked).toEqual([]);
        yield* asAgent(coach.updateTask(task.id, { title: "Ours" }));
        yield* settled;
        expect(calm.asked).toHaveLength(1);
        expect(probe.of("agent.change")).toHaveLength(4);
        expect(probe.of("agent.change").every(({ change }) => change.risk === null)).toBe(true);
      }),
      { decider: calm.decider },
    ),
  );
});
