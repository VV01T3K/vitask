import { describe, expect, it } from "bun:test";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { MIGRATIONS } from "../src/d1-migrations.ts";
import { countedFor, countFor, mayOpenWorkspace, sharedBudget, visitorOf } from "../src/usage.ts";

/** The part of D1 that usage.ts needs, on SQLite in memory. */
function database() {
  const sqlite = new DatabaseSync(":memory:");
  for (const [, sql] of MIGRATIONS) sqlite.exec(sql);
  const d1 = {
    prepare: (sql: string) => ({
      bind: (...values: SQLInputValue[]) => ({
        first: async () => sqlite.prepare(sql).get(...values) ?? null,
        run: async () => sqlite.prepare(sql).run(...values),
      }),
    }),
  } as unknown as D1Database;
  return { d1, rows: () => sqlite.prepare("SELECT key, amount FROM usage").all() };
}

const at =
  (time: number) =>
  <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.runPromise(
      TestClock.setTime(time).pipe(Effect.andThen(effect), Effect.provide(TestClock.layer())),
    );
const HOUR = 60 * 60_000;
const NOON = Date.UTC(2026, 0, 5, 12);

describe("the AI budget of all workspaces together", () => {
  const open = (d1: D1Database, total: number, perAddress = total, visitor?: string) =>
    sharedBudget(d1, { total, perAddress }, () => visitor);
  const took = (budget: ReturnType<typeof open>, tokens: number, time = NOON) =>
    at(time)(Effect.isSuccess(budget.reserve(tokens)));

  it("never goes over the limit, and has room again for what is given back", async () => {
    const budget = open(database().d1, 1_000);
    const reserved = await at(NOON)(
      Effect.forEach([1, 2, 3, 4, 5], () => Effect.option(budget.reserve(300)), {
        concurrency: "unbounded",
      }),
    );
    expect(reserved.map(({ _tag }) => _tag === "Some")).toEqual([true, true, true, false, false]);
    expect(await took(budget, 100)).toBe(true);
    if (reserved[0]?._tag === "Some") await at(NOON)(reserved[0].value.giveBack(250));
    expect(await took(budget, 251)).toBe(false);
    expect(await took(budget, 250)).toBe(true);
  });

  it("refuses a request that is larger than the whole budget", async () => {
    expect(await took(open(database().d1, 100), 101)).toBe(false);
  });

  it("starts over at midnight UTC", async () => {
    const budget = open(database().d1, 100);
    expect(await took(budget, 100, NOON + 12 * HOUR - 1)).toBe(true);
    expect(await took(budget, 100, NOON + 12 * HOUR)).toBe(true);
  });

  it("gives one address only its share, in all its workspaces together", async () => {
    const { d1, rows } = database();
    const bot = [open(d1, 1_000, 300, "bot"), open(d1, 1_000, 300, "bot")] as const;
    const first = await at(NOON)(bot[0].reserve(300));
    expect(await took(bot[1], 1)).toBe(false);
    // What it was refused is not missing for the others.
    expect(rows()).toMatchObject([{ amount: 300 }, { amount: 300 }]);
    expect(await took(open(d1, 1_000, 300, "someone"), 300)).toBe(true);
    await at(NOON)(first.giveBack(200));
    expect(await took(bot[1], 200)).toBe(true);
  });

  it("does not charge an address for what the whole budget refused", async () => {
    const { d1 } = database();
    expect(await took(open(d1, 1_000), 900)).toBe(true);
    expect(await took(open(d1, 1_000, 300, "late"), 300)).toBe(false);
    expect(await took(open(d1, 2_000, 300, "late"), 300)).toBe(true);
  });
});

describe("who a request counts for", () => {
  const from = (headers: Record<string, string>) => new Request("https://app.test/", { headers });

  it("is the address, not in plain sight, and nothing the client says", async () => {
    const visitor = await visitorOf(from({ "CF-Connecting-IP": "203.0.113.7" }), "secret");
    expect(visitor).not.toContain("203");
    expect(await visitorOf(from({ "CF-Connecting-IP": "203.0.113.8" }), "secret")).not.toBe(
      visitor,
    );
    const forged = from({ "X-Vitask-Visitor": "someone else" });
    expect(countedFor(countFor(visitor, forged))).toBe(visitor);
    expect(countedFor(countFor(undefined, forged))).toBeUndefined();
  });
});

describe("new workspaces", () => {
  const visit = (d1: D1Database, address: string | null, now = NOON) =>
    mayOpenWorkspace(
      new Request("https://app.test/api/snapshot", {
        headers: address === null ? {} : { "CF-Connecting-IP": address },
      }),
      d1,
      now,
    );
  const fill = async (d1: D1Database, address: string) => {
    for (let i = 0; i < 20; i++) expect(await visit(d1, address)).toBe(true);
  };

  it("are limited for each address, an hour at a time", async () => {
    const { d1 } = database();
    await fill(d1, "203.0.113.7");
    expect(await visit(d1, "203.0.113.7")).toBe(false);
    expect(await visit(d1, "203.0.113.8")).toBe(true);
    expect(await visit(d1, "203.0.113.7", NOON + HOUR)).toBe(true);
  });

  it("count an IPv6 network as one address", async () => {
    const { d1 } = database();
    await fill(d1, "2001:db8:1:2::1");
    expect(await visit(d1, "2001:db8:1:2:ffff::9")).toBe(false);
    expect(await visit(d1, "2001:db8:1:3::1")).toBe(true);
  });

  it("are not limited without an address", async () => {
    const { d1, rows } = database();
    for (let i = 0; i < 30; i++) expect(await visit(d1, null)).toBe(true);
    expect(rows()).toEqual([]);
  });

  it("forget addresses after a day", async () => {
    const { d1, rows } = database();
    await visit(d1, "203.0.113.7");
    await visit(d1, "203.0.113.8", NOON + 25 * HOUR);
    expect(rows()).toMatchObject([{ key: "workspaces:203.0.113.8" }]);
  });
});
