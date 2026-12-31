import type { CareTimer } from "@vitask/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

type DefaultTimer = Pick<
  CareTimer,
  "id" | "label" | "purpose" | "instructions" | "intervalSeconds" | "icon" | "color"
>;

/** The timers every new workspace starts with. */
export const DEFAULT_TIMERS: readonly DefaultTimer[] = [
  {
    id: "timer_hydration",
    label: "Hydration",
    purpose: "Drink some water",
    instructions:
      "When this fires, remind me to drink water. Keep it punchy, warm, and energizing.",
    intervalSeconds: 60 * 60,
    icon: "hydration",
    color: "#4f8fea",
  },
  {
    id: "timer_eye_rest",
    label: "Eye Rest (20-20-20)",
    purpose: "Look 20 feet away for 20 seconds",
    instructions:
      "When this fires, remind me to look 20 feet away for 20 seconds and reset my eyes.",
    intervalSeconds: 20 * 60,
    icon: "sun",
    color: "#41b06e",
  },
];

/** A workspace's schema, in order, each applied once in a transaction. Append; never edit a released one. */
const MIGRATIONS = {
  "0001_workspace": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      notes TEXT NOT NULL,
      status TEXT NOT NULL,
      parentId TEXT,
      estimateMinutes INTEGER,
      "order" REAL NOT NULL,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      completedAt INTEGER
    )`;
    yield* sql`CREATE INDEX tasks_parent ON tasks (parentId)`;
    yield* sql`CREATE TABLE timers (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      purpose TEXT NOT NULL,
      instructions TEXT NOT NULL,
      intervalSeconds INTEGER NOT NULL,
      enabled INTEGER NOT NULL,
      icon TEXT NOT NULL,
      color TEXT NOT NULL,
      isDefault INTEGER NOT NULL,
      nextFireAt INTEGER,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL
    )`;
    yield* sql`CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      startedAt INTEGER NOT NULL,
      endedAt INTEGER,
      endReason TEXT,
      maxEndsAt INTEGER NOT NULL,
      debrief TEXT,
      debriefSource TEXT
    )`;
    yield* sql`CREATE UNIQUE INDEX sessions_one_open ON sessions ((1)) WHERE status != 'ended'`;
    yield* sql`CREATE TABLE nudges (
      id TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL,
      timerId TEXT NOT NULL,
      timerLabel TEXT NOT NULL,
      message TEXT NOT NULL,
      source TEXT NOT NULL,
      firedAt INTEGER NOT NULL,
      UNIQUE (timerId, firedAt)
    )`;
    yield* sql`CREATE INDEX nudges_session ON nudges (sessionId, firedAt)`;
    yield* sql`CREATE TABLE hypes (
      taskId TEXT PRIMARY KEY,
      taskTitle TEXT NOT NULL,
      sessionId TEXT,
      message TEXT,
      source TEXT,
      createdAt INTEGER NOT NULL
    )`;
    yield* sql`CREATE INDEX hypes_unwritten ON hypes (taskId) WHERE message IS NULL`;
    yield* sql`CREATE TABLE turns (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      "trigger" TEXT NOT NULL,
      runId TEXT,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      inputTokens INTEGER NOT NULL,
      outputTokens INTEGER NOT NULL,
      cacheReadTokens INTEGER NOT NULL,
      costUsd REAL,
      latencyMs INTEGER,
      outcome TEXT NOT NULL,
      error TEXT
    )`;
    yield* sql`CREATE INDEX turns_at ON turns (at)`;

    const now = yield* Clock.currentTimeMillis;
    for (const [index, timer] of DEFAULT_TIMERS.entries()) {
      const at = now + index;
      const row = { ...timer, enabled: 1, isDefault: 1, createdAt: at, updatedAt: at };
      yield* sql`INSERT INTO timers ${sql.insert(row)}`;
    }
  }),
  "0002_agent_changes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE changes (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      agentName TEXT NOT NULL,
      action TEXT NOT NULL,
      title TEXT NOT NULL,
      tasks TEXT NOT NULL,
      timers TEXT NOT NULL,
      undoneAt INTEGER
    )`;
  }),
  "0003_nudge_dismissed": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE nudges ADD COLUMN dismissedAt INTEGER`;
  }),
  "0004_sizes": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE sizes (
      taskId TEXT PRIMARY KEY,
      minutes INTEGER,
      createdAt INTEGER NOT NULL
    )`;
  }),
  "0005_next": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE next (
      sessionId TEXT PRIMARY KEY,
      taskId TEXT,
      createdAt INTEGER NOT NULL
    )`;
  }),
  "0006_change_risk": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE changes ADD COLUMN risk TEXT`;
  }),
  "0007_urgency": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE tasks ADD COLUMN urgency TEXT`;
    // The images of tasks in the log are JSON. A quote inside a text is escaped there, so this only finds the key.
    yield* sql`UPDATE changes SET tasks = replace(tasks, '"order":', '"urgency":null,"order":')`;
    yield* sql`CREATE TABLE timings (
      taskId TEXT PRIMARY KEY,
      urgency TEXT,
      dueOn TEXT,
      checkAt INTEGER,
      writtenAt INTEGER NOT NULL
    )`;
  }),
  "0008_dumps": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE dumps (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      added INTEGER,
      createdAt INTEGER NOT NULL
    )`;
  }),
  "0009_steps": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ALTER TABLE timings ADD COLUMN stuck INTEGER NOT NULL DEFAULT 0`;
    yield* sql`ALTER TABLE dumps ADD COLUMN taskId TEXT`;
  }),
};

export const migrate = Migrator.make({})({
  loader: Migrator.fromRecord(MIGRATIONS),
  table: "migrations",
}).pipe(Effect.orDie);
