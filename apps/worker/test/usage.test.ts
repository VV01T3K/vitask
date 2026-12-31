import { describe, expect, it } from "bun:test";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { MIGRATIONS } from "../src/d1-migrations.ts";
import { mayOpenWorkspace, sharedBudget } from "../src/usage.ts";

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
  <A>(effect: Effect.Effect<A>) =>
    Effect.runPromise(
      TestClock.setTime(time).pipe(Effect.andThen(effect), Effect.provide(TestClock.layer())),
    );
const HOUR = 60 * 60_000;
const NOON = Date.UTC(2026, 0, 5, 12);

describe("the AI budget of all workspaces together", () => {
  it("never goes over the limit, and has room again for what is given back", async () => {
    const { d1 } = database();
    const budget = sharedBudget(d1, 1_000);
    const reserved = await at(NOON)(
      Effect.forEach([1, 2, 3, 4, 5], () => budget.reserve(300), { concurrency: "unbounded" }),
    );
    expect(reserved).toEqual([true, true, true, false, false]);
    expect(await at(NOON)(budget.reserve(100))).toBe(true);
    await at(NOON)(budget.giveBack(250));
    expect(await at(NOON)(budget.reserve(251))).toBe(false);
    expect(await at(NOON)(budget.reserve(250))).toBe(true);
  });

  it("refuses a request that is larger than the whole budget", async () => {
    expect(await at(NOON)(sharedBudget(database().d1, 100).reserve(101))).toBe(false);
  });

  it("starts over at midnight UTC", async () => {
    const budget = sharedBudget(database().d1, 100);
    expect(await at(NOON + 12 * HOUR - 1)(budget.reserve(100))).toBe(true);
    expect(await at(NOON + 12 * HOUR)(budget.reserve(100))).toBe(true);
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
