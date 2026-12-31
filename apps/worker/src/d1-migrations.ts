// Alchemy applies migrations/ to the accounts database, on Cloudflare and in development. workerd on its own (the
// container in deploy/) has no way to migrate a D1 database, so there the Worker does it before its first request.
// Bookkeeping is the `d1_migrations` table that wrangler uses.
import betterAuth0001 from "../migrations/0001_better_auth.sql";
import agents0002 from "../migrations/0002_agents.sql";
import usage0003 from "../migrations/0003_usage.sql";

/** Every file in migrations/, in order (a unit test keeps this list in step with the directory). */
export const MIGRATIONS: readonly (readonly [name: string, sql: string])[] = [
  ["0001_better_auth.sql", betterAuth0001],
  ["0002_agents.sql", agents0002],
  ["0003_usage.sql", usage0003],
];

const BOOKKEEPING = `CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`;

/** The databases that this isolate has seen up to date. */
const upToDate = new WeakSet<D1Database>();

/** Applies the migrations the database has not recorded yet, each in one transaction with its record. */
export async function applyMigrations(db: D1Database): Promise<void> {
  if (upToDate.has(db)) return;
  await db.prepare(BOOKKEEPING).run();
  const applied = async () => {
    const { results } = await db.prepare("SELECT name FROM d1_migrations").all<{ name: string }>();
    return new Set(results.map((row) => row.name));
  };
  const done = await applied();
  for (const [name, sql] of MIGRATIONS) {
    if (done.has(name)) continue;
    const statements = sql
      .split(/;\s*(?:\n|$)/)
      .filter((statement) => statement.trim() !== "")
      .map((statement) => db.prepare(statement));
    try {
      await db.batch([
        ...statements,
        db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name),
      ]);
    } catch (error) {
      // Two first requests may migrate at once. The slower one's transaction is undone, and finds it recorded.
      if (!(await applied()).has(name)) throw error;
    }
  }
  upToDate.add(db);
}
