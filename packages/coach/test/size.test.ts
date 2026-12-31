import { describe, expect, it } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { json } from "node:stream/consumers";

import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { Coach, remoteDecider, scriptedDecider, Store } from "../src/index.ts";
import { withCoach } from "./helpers.ts";

/** Waits until every task is sized or given up on: the model answers in real time, not in the test clock's. */
const settled = Effect.gen(function* () {
  const store = yield* Store;
  const tick = Effect.promise(() => new Promise<void>((done) => setTimeout(done, 1)));
  while ((yield* store.undecidedSizes).length > 0) yield* tick;
  yield* tick;
});

const lastTurn = Effect.gen(function* () {
  const turns = yield* (yield* Coach).turns(20);
  return turns.find(({ trigger }) => trigger === "size");
});

const answer = (level: number, confidence: number) => ({
  size: {
    type: "score" as const,
    score: level,
    legend: {},
    probabilities: { [level]: confidence },
    confidence,
  },
});

/** Answers as many tasks as there are answers, and records what it was asked about. */
function decider(...answers: ReturnType<typeof answer>[]) {
  const asked: unknown[] = [];
  return {
    asked,
    decider: scriptedDecider((state, { size }) => {
      if (!size) throw new Error("not about the size");
      asked.push(state);
      const next = answers.shift();
      if (!next) throw new Error("the model is down");
      return next;
    }),
  };
}

describe("the size of a task", () => {
  const sure = decider(answer(2, 0.3), answer(0, 0.9));
  it(
    "is suggested once the task is saved, until the user gives an estimate",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        const task = yield* coach.createTask({ title: "Write the report", notes: "Q3" });
        yield* coach.createTask({ title: "Collect numbers", parentId: task.id });
        yield* coach.createTask({ title: "Known", estimateMinutes: 5 });
        yield* settled;
        expect(sure.asked).toEqual([
          { title: "Write the report", notes: "Q3" },
          { title: "Collect numbers", stepOf: "Write the report" },
        ]);
        expect(probe.of("task.sized").map(({ size }) => size.minutes)).toEqual([30, 5]);
        expect(yield* lastTurn).toMatchObject({ inputTokens: 100 });

        yield* coach.updateTask(task.id, { estimateMinutes: 45 });
        expect((yield* coach.snapshot).sizes).toHaveLength(1);
        yield* coach.deleteTask(task.id);
        expect((yield* coach.snapshot).sizes).toEqual([]);
      }),
      { decider: sure.decider },
    ),
  );

  const forAgents = decider(answer(1, 0.9), answer(0, 0.9));
  it(
    "is suggested for the tasks and steps an agent adds, too",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        yield* coach.createTasks([{ title: "Trip", steps: [{ title: "Book" }] }]);
        yield* settled;
        expect(probe.of("task.sized").map(({ size }) => size.minutes)).toEqual([15, 5]);
      }),
      { decider: forAgents.decider },
    ),
  );

  const unsure = decider(answer(2, 0.2));
  it(
    "is not suggested when the model is unsure or down, and it is not asked again",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        yield* coach.createTask({ title: "Something" });
        yield* settled;
        yield* coach.createTask({ title: "Something else" });
        yield* settled;
        yield* TestClock.adjust("1 hour");
        expect(unsure.asked).toHaveLength(2);
        expect(probe.of("task.sized")).toEqual([]);
        expect(yield* lastTurn).toMatchObject({
          outcome: "error",
          error: "The provider gave no usable answer.",
        });
      }),
      { decider: unsure.decider },
    ),
  );

  it(
    "is never guessed without a decision model",
    withCoach(
      Effect.fnUntraced(function* () {
        const coach = yield* Coach;
        yield* coach.createTask({ title: "Something" });
        yield* TestClock.adjust("1 second");
        expect(yield* coach.turns(10)).toEqual([]);
      }),
    ),
  );
});

describe("a decision model over HTTP", () => {
  const question = { ok: { type: "noul" as const, instructions: "Is it fine?" } };
  const reply = {
    answers: { ok: { type: "noul", noul: 0.8 } },
    usage: { input_tokens: 1_000_000, output_tokens: 0 },
  };
  const ask = async (status: number, body: unknown) => {
    let request: unknown;
    const server = createServer((received, response) => {
      void json(received).then((sent) => {
        request = [received.headers.authorization, sent];
        response.writeHead(status).end(JSON.stringify(body));
      });
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const model = remoteDecider({
      name: "cloudflare",
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
      key: "secret",
      model: "clef-2",
      price: 0.24,
    });
    const result = await Effect.runPromise(
      model.decide({ a: 1 }, question).pipe(
        Effect.map(({ answers, costUsd }) => ({ yes: answers.ok.probability, costUsd })),
        Effect.catch(({ message }) => Effect.succeed(message)),
      ),
    );
    server.closeAllConnections();
    server.close();
    return { request, result };
  };

  it("is asked in the format of Jev and Clef, and answers with or without an envelope", async () => {
    const plain = await ask(200, reply);
    expect(plain.request).toEqual([
      "Bearer secret",
      { model: "clef-2", state: { a: 1 }, questions: question },
    ]);
    expect(plain.result).toEqual({ yes: 0.8, costUsd: 0.24 });
    const wrapped = await ask(200, { success: true, errors: [], result: reply });
    expect(wrapped.result).toEqual(plain.result);
  });

  it("fails on a refusal and on an answer it cannot read", async () => {
    expect((await ask(429, { error: "slow down, secret" })).result).toBe(
      "The provider answered with error 429.",
    );
    expect(typeof (await ask(200, { answers: {} })).result).toBe("string");
  });
});
