import { describe, expect, it } from "bun:test";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { MIGRATIONS } from "../src/d1-migrations.ts";
import { Expiry } from "../src/expiry.ts";

const DAY = 24 * 60 * 60_000;
const NOW = Date.UTC(2026, 0, 5);

function workspace({ onQuery = () => {} } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  for (const [, sql] of MIGRATIONS) sqlite.exec(sql);
  const db = {
    prepare: (sql: string) => ({
      bind: (...values: SQLInputValue[]) => ({
        first: async () => {
          onQuery();
          return sqlite.prepare(sql).get(...values) ?? null;
        },
      }),
    }),
  } as unknown as D1Database;
  const stored = new Map<string, unknown>();
  let writes = 0;
  const kv = {
    get: <T>(key: string) => stored.get(key) as T | undefined,
    put: (key: string, value: unknown) => {
      writes++;
      stored.set(key, value);
    },
  };
  const expiry = new Expiry({ kv, db, id: "w1", lifetimeMs: 90 * DAY });
  return {
    expiry,
    writes: () => writes,
    signUp: () =>
      sqlite.exec(
        `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, workspaceId)
         VALUES ('u1', 'U', 'u@example.invalid', 0, 0, 0, 'w1')`,
      ),
  };
}

describe("an anonymous workspace", () => {
  it("is over 90 days after it was last used", async () => {
    const { expiry, writes } = workspace();
    expect(expiry.at(NOW)).toBe(NOW + 90 * DAY);
    expiry.used(NOW + DAY / 2);
    expect(writes()).toBe(1); // not on every request
    expiry.used(NOW + 30 * DAY);
    expect(await expiry.isOver(NOW + 119 * DAY, false)).toBe(false);
    expect(await expiry.isOver(NOW + 120 * DAY, false)).toBe(true);
  });

  it("stays while it is open in a browser, and when it is used at the last moment", async () => {
    const open = workspace();
    open.expiry.used(NOW);
    expect(await open.expiry.isOver(NOW + 90 * DAY, true)).toBe(false);
    expect(open.expiry.at(NOW)).toBe(NOW + 180 * DAY);

    const late: ReturnType<typeof workspace> = workspace({
      onQuery: () => late.expiry.used(NOW + 90 * DAY),
    });
    late.expiry.used(NOW);
    expect(await late.expiry.isOver(NOW + 90 * DAY, false)).toBe(false);
  });
});

it("a workspace that belongs to an account is never over", async () => {
  const { expiry, signUp } = workspace();
  expiry.used(NOW);
  signUp();
  for (const days of [90, 180, 3_600])
    expect(await expiry.isOver(NOW + days * DAY, false)).toBe(false);
});
