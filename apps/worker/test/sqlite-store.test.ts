import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CoachRuntime } from "@vitask/coach";
import { TurnLogEntry } from "@vitask/protocol";
import { describe, expect, it } from "vite-plus/test";

import { migrate, MIGRATIONS } from "../src/migrations.ts";
import { SqliteWorkspaceStore } from "../src/sqlite-store.ts";

async function database() {
  const db = await openNodeSqliteDatabase(":memory:");
  await migrate(db);
  return db;
}

describe("migrations", () => {
  it("applies each version once", async () => {
    const db = await openNodeSqliteDatabase(":memory:");
    expect(await migrate(db)).toBe(MIGRATIONS.at(-1)!.version);
    expect(await migrate(db)).toBe(MIGRATIONS.at(-1)!.version);
    const rows = await db.all<{ version: number }>("SELECT version FROM schema_migrations");
    expect(rows).toHaveLength(MIGRATIONS.length);
  });

  it("removes the chat's data from a version 1 workspace and keeps the rest", async () => {
    const db = await openNodeSqliteDatabase(":memory:");
    await db.exec(
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)",
    );
    for (const statement of MIGRATIONS[0]!.statements) await db.exec(statement);
    await db.run("INSERT INTO schema_migrations (version, applied_at) VALUES (1, 1)");
    await db.run(
      "INSERT INTO memory_facts (id, text, created_at) VALUES ('m', 'Works at night', 1)",
    );
    await db.run(
      `INSERT INTO sessions (id, status, started_at, max_ends_at, handoff_at)
       VALUES ('s', 'ended', 1, 9, 5)`,
    );
    await db.run(
      `INSERT INTO turn_log (id, at, trigger, conversation_id, provider, model, input_tokens, output_tokens, cache_read_tokens, tool_calls_json, outcome)
       VALUES ('t', 100, 'chat', '1', 'groq', 'm', 10, 5, 0, '["list_tasks"]', 'ok')`,
    );

    await migrate(db);

    const tables = await db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    );
    const names = tables.map((table) => table.name);
    for (const gone of ["memory_facts", "approvals", "plans", "chat_events"])
      expect(names).not.toContain(gone);
    const store = new SqliteWorkspaceStore(db);
    expect((await store.getSession("s"))?.status).toBe("ended");
    // Old chat requests still count towards the day's budget, and clients can read them.
    expect(await store.tokensSince(0)).toBe(15);
    expect(TurnLogEntry.parse((await store.listTurns(1))[0]).trigger).toBe("chat");
  });
});

describe("SqliteWorkspaceStore", () => {
  it("round-trips tasks and deletes steps with their parent", async () => {
    const store = new SqliteWorkspaceStore(await database());
    const base = {
      notes: "",
      status: "open" as const,
      estimateMinutes: 15,
      order: 1,
      createdAt: 1,
      updatedAt: 1,
      completedAt: null,
    };
    await store.insertTask({ ...base, id: "p", title: "Parent", parentId: null });
    await store.insertTask({ ...base, id: "c", title: "Child", parentId: "p", order: 2 });
    expect(await store.getTask("c")).toEqual({
      ...base,
      id: "c",
      title: "Child",
      parentId: "p",
      order: 2,
    });
    expect(
      await store.updateTask("p", { status: "done", completedAt: 5, updatedAt: 5 }),
    ).toMatchObject({ status: "done", completedAt: 5 });
    expect(await store.countTasks()).toBe(2);
    expect(await store.deleteTask("p")).toEqual(["p", "c"]);
    expect(await store.deleteTask("p")).toEqual([]);
  });

  it("guards duplicates and conditional transitions in SQL", async () => {
    const store = new SqliteWorkspaceStore(await database());
    const nudge = {
      id: "n1",
      sessionId: "s",
      timerId: "t",
      timerLabel: "L",
      message: "m",
      source: "ai" as const,
      firedAt: 7,
    };
    expect(await store.insertNudge(nudge)).toBe(true);
    expect(await store.insertNudge({ ...nudge, id: "n2" })).toBe(false);
    expect(await store.hasNudge("t", 7)).toBe(true);

    const hype = {
      taskId: "t",
      taskTitle: "T",
      sessionId: null,
      message: null,
      source: null,
      createdAt: 1,
    };
    expect(await store.claimHype(hype)).toBe(true);
    expect(await store.claimHype(hype)).toBe(false);
    expect(await store.setHypeMessage("t", "yay", "ai")).toMatchObject({
      message: "yay",
      source: "ai",
    });
  });

  it("tracks sessions, timers and the token budget", async () => {
    const store = new SqliteWorkspaceStore(await database());
    await store.insertSession({
      id: "s",
      status: "active",
      startedAt: 1,
      endedAt: null,
      endReason: null,
      maxEndsAt: 9,
      debrief: null,
      debriefSource: null,
    });
    expect(
      await store.transitionSession("s", "active", {
        status: "wrapping_up",
        endedAt: 4,
        endReason: "user",
      }),
    ).toMatchObject({ status: "wrapping_up" });
    expect(await store.transitionSession("s", "active", { status: "wrapping_up" })).toBeUndefined();
    await store.setSessionTasks("s", { wrapUpTaskId: 3 });
    expect(await store.getSessionTasks("s")).toEqual({
      guardTaskId: null,
      wrapUpTaskId: 3,
    });

    await store.insertTimer({
      id: "tm",
      label: "Water",
      purpose: "",
      instructions: "",
      intervalSeconds: 60,
      enabled: true,
      icon: "hydration",
      color: "#4f8fea",
      isDefault: true,
      nextFireAt: null,
      createdAt: 1,
      updatedAt: 1,
    });
    expect(await store.updateTimer("tm", { enabled: false, updatedAt: 2 })).toMatchObject({
      enabled: false,
      isDefault: true,
    });
    await store.setTimerTask("tm", 12);
    expect(await store.getTimerTask("tm")).toBe(12);

    const turn = {
      id: "a",
      at: 100,
      trigger: "hype" as const,
      runId: "r",
      provider: "groq",
      model: "m",
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      costUsd: 0.001,
      latencyMs: 30,
      outcome: "ok" as const,
      error: null,
    };
    await store.insertTurn(turn);
    await store.insertTurn({ ...turn, id: "b", at: 50 });
    expect(await store.tokensSince(60)).toBe(15);
    expect((await store.listTurns(5)).map((t) => t.id)).toEqual(["a", "b"]);
  });
});

describe("coach on SQLite", () => {
  it("runs a whole session with pi tables and host tables in one database", async () => {
    const db = await database();
    const faux = fauxProvider({ provider: "faux", models: [{ id: "coach", reasoning: false }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage("Nailed it."), fauxAssistantMessage("Good session.")]);
    const store = new SqliteWorkspaceStore(db);
    const runtime = await CoachRuntime.open({
      storage: await SqliteStorage.open(db, { prefix: "pi_" }),
      store,
      models,
      config: { provider: "faux", model: "coach" },
    });
    runtime.resume();
    await runtime.startSession();
    const task = await runtime.createTask({ title: "From SQLite" });
    await runtime.completeTask(task.id);
    let message: string | null | undefined;
    for (let i = 0; i < 200 && !message; i++) {
      message = (await store.getHype(task.id))?.message;
      if (!message) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(message).toBe("Nailed it.");
    expect(await runtime.endSession()).toMatchObject({ status: "ended", debrief: "Good session." });
    const tables = await db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pi_%'",
    );
    expect(tables.length).toBeGreaterThan(0);
    await runtime.close();
  });
});
