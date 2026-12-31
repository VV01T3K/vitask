import { describe, expect, it } from "bun:test";

import * as Effect from "effect/Effect";

import { Coach, ModelError, readSplit, splitLines } from "../src/index.ts";
import { withCoach } from "./helpers.ts";

const ID = "dump_12345678";

describe("the model's list", () => {
  it("has tasks with details and steps", () => {
    expect(
      readSplit("Here:\n- Call Bo\n  > 601\n  > after 5\n- Trip\n  - Book\n  - Pack\n* Milk"),
    ).toEqual([
      { title: "Call Bo", notes: "601\nafter 5", steps: [] },
      {
        title: "Trip",
        notes: "",
        steps: [
          { title: "Book", notes: "" },
          { title: "Pack", notes: "" },
        ],
      },
      { title: "Milk", notes: "", steps: [] },
    ]);
  });

  it("can be empty, but not without the format or longer than fits", () => {
    expect(readSplit("nothing")).toEqual([]);
    expect(readSplit("Sorry, I cannot do that.")).toBeUndefined();
    expect(readSplit("- x\n".repeat(101))).toBeUndefined();
    expect(readSplit(`- x\n${"  - y\n".repeat(21)}`)).toBeUndefined();
  });
});

it("without a model every line is a task, and a long one is kept whole", () => {
  const long = "word ".repeat(60).trim();
  const [milk, book, rest] = splitLines(`1. milk\n\n- [ ] book\n${long}`);
  expect([milk?.title, book?.title]).toEqual(["milk", "book"]);
  expect(rest?.title.length).toBeLessThanOrEqual(200);
  expect(rest?.notes).toBe(long);
});

describe("splitting notes", () => {
  it(
    "adds the tasks as one change that can be undone, and only once",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        probe.answers.push("- Call Bo\n- Trip\n  - Book");
        expect(yield* coach.splitNotes({ id: ID, text: "bo, trip" })).toBe(3);
        expect(yield* coach.splitNotes({ id: ID, text: "bo, trip" })).toBe(3);
        expect(probe.questions).toHaveLength(1);
        expect((yield* coach.snapshot).tasks).toHaveLength(3);
        const changes = yield* coach.changes(10);
        expect(changes).toMatchObject([{ agentName: "Coach", title: "Call Bo and 2 more" }]);
        yield* coach.undoChange(changes[0]!.id);
        expect((yield* coach.snapshot).tasks).toEqual([]);
      }),
    ),
  );

  it(
    "makes a task of every line when the model fails",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        probe.answers.push(new ModelError({ message: "down" }));
        expect(yield* coach.splitNotes({ id: ID, text: "milk\nbread" })).toBe(2);
        expect((yield* coach.snapshot).tasks.map(({ title }) => title)).toEqual(["milk", "bread"]);
      }),
    ),
  );

  it(
    "adds nothing when there is nothing to do in them",
    withCoach(
      Effect.fnUntraced(function* (probe) {
        const coach = yield* Coach;
        probe.answers.push("nothing");
        expect(yield* coach.splitNotes({ id: ID, text: "What a day." })).toBe(0);
        expect(yield* coach.changes(10)).toEqual([]);
      }),
    ),
  );
});
