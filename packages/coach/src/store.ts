import {
  CareTimer,
  type ChangeRisk,
  Hype,
  NextTask,
  Nudge,
  Session,
  Task,
  TaskSize,
  TaskTiming,
  type TextSource,
  TurnLogEntry,
} from "@vitask/protocol";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { StoredChange } from "./changes.ts";
import { migrate } from "./migrations.ts";

/** Columns are named after the contract's fields, so a row is the object, except that SQLite has no booleans. */
const TimerRow = Schema.Struct({
  ...CareTimer.fields,
  enabled: Schema.BooleanFromBit,
  isDefault: Schema.BooleanFromBit,
});

const TimingRow = Schema.Struct({ ...TaskTiming.fields, stuck: Schema.BooleanFromBit });

/** The images are JSON columns. */
const ChangeRow = Schema.Struct({
  ...StoredChange.fields,
  tasks: Schema.fromJsonString(StoredChange.fields.tasks),
  timers: Schema.fromJsonString(StoredChange.fields.timers),
});
const encodeChange = Schema.encodeSync(ChangeRow);
/** History is for looking back and undoing, so it does not grow forever. */
const CHANGES_KEPT = 200;
const SESSIONS_KEPT = 100;
const TURNS_KEPT = 1000;
/** Of tasks that are gone: undoing an agent's change can bring those back. */
const HYPES_KEPT = CHANGES_KEPT;
/** Only so that a request that is sent again adds nothing twice. */
const DUMPS_KEPT = 20;

/** Notes to split into tasks; `added` is null until that is done. */
const Dump = Schema.Struct({
  id: Schema.String,
  /** The task to find steps for, instead of notes. */
  taskId: Schema.NullOr(Schema.String),
  text: Schema.String,
  added: Schema.NullOr(Schema.Finite),
});

type Row = Record<string, unknown>;
const toRow = (value: object): Row =>
  Object.fromEntries(
    Object.entries(value).map(([key, field]) => [
      key,
      typeof field === "boolean" ? Number(field) : field,
    ]),
  );

type Changes<A> = { readonly [K in keyof A]?: A[K] | undefined };

/**
 * One workspace's data in its own SQLite database. A failing query is a bug or a broken disk, not something a caller
 * can handle, so it is a defect.
 */
export class Store extends Context.Service<Store>()("@vitask/coach/Store", {
  make: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* migrate;

    const rows = <S extends Schema.ConstraintDecoder<unknown>>(
      schema: S,
      query: Effect.Effect<ReadonlyArray<unknown>, unknown>,
    ) => {
      const decode = Schema.decodeUnknownEffect(Schema.Array(schema));
      return query.pipe(Effect.flatMap(decode), Effect.orDie);
    };
    const first = <S extends Schema.ConstraintDecoder<unknown>>(
      schema: S,
      query: Effect.Effect<ReadonlyArray<unknown>, unknown>,
    ) => rows(schema, query).pipe(Effect.map((found): S["Type"] | undefined => found[0]));

    const insert = (table: string, value: object) =>
      sql`INSERT INTO ${sql(table)} ${sql.insert(toRow(value))}`.pipe(Effect.orDie, Effect.asVoid);
    const set = (changes: object) =>
      sql.update(
        toRow(
          Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)),
        ),
      );

    return {
      /** Runs the effect's reads and writes as one unit; a failure undoes them. */
      transaction: <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
        sql.withTransaction(effect).pipe(Effect.catchTag("SqlError", Effect.die)),

      tasks: rows(Task, sql`SELECT * FROM tasks ORDER BY "order", createdAt`),
      task: (id: string) => first(Task, sql`SELECT * FROM tasks WHERE id = ${id}`),
      insertTask: (task: Task) => insert("tasks", task),
      updateTask: (id: string, changes: Changes<Task>) =>
        first(Task, sql`UPDATE tasks SET ${set(changes)} WHERE id = ${id} RETURNING *`),
      /** Deletes the task and its steps; returns what it removed. */
      deleteTask: (id: string) =>
        rows(Task, sql`DELETE FROM tasks WHERE id = ${id} OR parentId = ${id} RETURNING *`).pipe(
          Effect.tap(
            Effect.orDie(sql`DELETE FROM sizes WHERE taskId NOT IN (SELECT id FROM tasks)`),
          ),
          Effect.tap(
            Effect.orDie(sql`DELETE FROM timings WHERE taskId NOT IN (SELECT id FROM tasks)`),
          ),
        ),

      timers: rows(TimerRow, sql`SELECT * FROM timers ORDER BY createdAt, id`),
      timer: (id: string) => first(TimerRow, sql`SELECT * FROM timers WHERE id = ${id}`),
      insertTimer: (timer: CareTimer) => insert("timers", timer),
      updateTimer: (id: string, changes: Changes<CareTimer>) =>
        first(TimerRow, sql`UPDATE timers SET ${set(changes)} WHERE id = ${id} RETURNING *`),
      deleteTimer: (id: string) =>
        first(TimerRow, sql`DELETE FROM timers WHERE id = ${id} RETURNING *`),

      session: (id: string) => first(Session, sql`SELECT * FROM sessions WHERE id = ${id}`),
      latestSession: first(Session, sql`SELECT * FROM sessions ORDER BY startedAt DESC LIMIT 1`),
      /** The session that is running or being wrapped up; there is at most one. */
      openSession: first(Session, sql`SELECT * FROM sessions WHERE status != 'ended'`),
      insertSession: (session: Session) =>
        insert("sessions", session).pipe(
          Effect.andThen(
            sql`DELETE FROM sessions WHERE rowid <= (SELECT MAX(rowid) FROM sessions) - ${SESSIONS_KEPT}`,
          ),
          Effect.andThen(sql`DELETE FROM nudges WHERE sessionId NOT IN (SELECT id FROM sessions)`),
          Effect.orDie,
          Effect.asVoid,
        ),
      /** Changes a session only while it is still in `from`, so of two that race to end it one wins. */
      moveSession: (id: string, from: Session["status"], changes: Changes<Session>) =>
        first(
          Session,
          sql`UPDATE sessions SET ${set(changes)} WHERE id = ${id} AND status = ${from} RETURNING *`,
        ),

      nudges: (sessionId: string) =>
        rows(Nudge, sql`SELECT * FROM nudges WHERE sessionId = ${sessionId} ORDER BY firedAt`),
      insertNudge: (nudge: Nudge) => insert("nudges", nudge),
      nudge: (id: string) => first(Nudge, sql`SELECT * FROM nudges WHERE id = ${id}`),
      /** Undefined when it is dismissed already. */
      dismissNudge: (id: string, dismissedAt: number) =>
        first(
          Nudge,
          sql`UPDATE nudges SET ${set({ dismissedAt })} WHERE id = ${id} AND dismissedAt IS NULL RETURNING *`,
        ),
      latestNudge: (timerId: string) =>
        first(
          Nudge,
          sql`SELECT * FROM nudges WHERE timerId = ${timerId} ORDER BY firedAt DESC LIMIT 1`,
        ),

      /** Records that a completed task gets a hype, unless it already has one. */
      claimHype: (hype: Hype) =>
        first(
          Hype,
          Effect.andThen(
            sql`DELETE FROM hypes WHERE rowid <= (SELECT MAX(rowid) FROM hypes) - ${HYPES_KEPT}
              AND message IS NOT NULL AND taskId NOT IN (SELECT id FROM tasks)`,
            sql`INSERT INTO hypes ${sql.insert(toRow(hype))} ON CONFLICT (taskId) DO NOTHING RETURNING *`,
          ),
        ),
      /** Forgets the hype for completing the task at that time, written or not. */
      deleteHype: (taskId: string, completedAt: number) =>
        sql`DELETE FROM hypes WHERE taskId = ${taskId} AND createdAt = ${completedAt}`.pipe(
          Effect.orDie,
          Effect.asVoid,
        ),
      hype: (taskId: string) => first(Hype, sql`SELECT * FROM hypes WHERE taskId = ${taskId}`),
      hypes: (limit: number) =>
        rows(Hype, sql`SELECT * FROM hypes ORDER BY createdAt DESC LIMIT ${limit}`).pipe(
          Effect.map((newestFirst) => newestFirst.toReversed()),
        ),
      unwrittenHypes: rows(Hype, sql`SELECT * FROM hypes WHERE message IS NULL`),
      writeHype: (taskId: string, message: string, source: TextSource) =>
        first(
          Hype,
          sql`UPDATE hypes SET ${set({ message, source })} WHERE taskId = ${taskId} RETURNING *`,
        ),

      /** Records that a task gets a guess at its size. */
      claimSize: (taskId: string, createdAt: number) =>
        insert("sizes", { taskId, minutes: null, createdAt }),
      undecidedSizes: rows(
        Schema.Struct({ taskId: Schema.String }),
        sql`SELECT taskId FROM sizes WHERE minutes IS NULL`,
      ),
      writeSize: ({ taskId, minutes }: TaskSize) =>
        first(
          TaskSize,
          sql`UPDATE sizes SET ${set({ minutes })} WHERE taskId = ${taskId} RETURNING taskId, minutes`,
        ),
      /** Drops the guess, or the plan to make one. */
      deleteSize: (taskId: string) =>
        sql`DELETE FROM sizes WHERE taskId = ${taskId}`.pipe(Effect.orDie, Effect.asVoid),
      sizes: rows(TaskSize, sql`SELECT taskId, minutes FROM sizes WHERE minutes IS NOT NULL`),

      /** Records that the coach has to guess when a task should be done, from the text it got at that moment. */
      claimTiming: (taskId: string, writtenAt: number) =>
        sql`INSERT OR REPLACE INTO timings ${sql.insert({ taskId, urgency: null, dueOn: null, checkAt: writtenAt, writtenAt })}`.pipe(
          Effect.orDie,
          Effect.asVoid,
        ),
      dueTimings: (now: number) =>
        rows(
          Schema.Struct({ taskId: Schema.String, writtenAt: Schema.Finite }),
          sql`SELECT taskId, writtenAt FROM timings WHERE checkAt <= ${now}`,
        ),
      /** Undefined when the task is gone or has got another text since. */
      writeTiming: (
        { taskId, writtenAt }: { readonly taskId: string; readonly writtenAt: number },
        changes: Changes<Omit<TaskTiming, "taskId"> & { checkAt: number | null }>,
      ) =>
        first(
          TimingRow,
          sql`UPDATE timings SET ${set(changes)} WHERE taskId = ${taskId} AND writtenAt = ${writtenAt}
            RETURNING taskId, urgency, dueOn, stuck`,
        ),
      /** Gives up on a first guess; a day that is still to be found is looked for again later. */
      failTiming: (
        { taskId, writtenAt }: { readonly taskId: string; readonly writtenAt: number },
        checkAt: number,
      ) =>
        Effect.andThen(
          sql`DELETE FROM timings WHERE taskId = ${taskId} AND writtenAt = ${writtenAt} AND urgency IS NULL`,
          sql`UPDATE timings SET checkAt = ${checkAt} WHERE taskId = ${taskId} AND writtenAt = ${writtenAt}`,
        ).pipe(Effect.orDie, Effect.asVoid),
      timings: rows(
        TimingRow,
        sql`SELECT taskId, urgency, dueOn, stuck FROM timings WHERE urgency IS NOT NULL`,
      ),

      /** Records that the coach has to split these notes into tasks, unless it got them before. */
      claimDump: (dump: {
        readonly id: string;
        readonly taskId: string | null;
        readonly text: string;
        readonly createdAt: number;
      }) =>
        Effect.andThen(
          sql`INSERT OR IGNORE INTO dumps ${sql.insert({ ...dump, added: null })}`,
          sql`DELETE FROM dumps WHERE added IS NOT NULL
            AND rowid <= (SELECT MAX(rowid) FROM dumps) - ${DUMPS_KEPT}`,
        ).pipe(Effect.orDie, Effect.asVoid),
      unsplitDumps: rows(Dump, sql`SELECT id, taskId, text, added FROM dumps WHERE added IS NULL`),
      dump: (id: string) =>
        first(Dump, sql`SELECT id, taskId, text, added FROM dumps WHERE id = ${id}`),
      /** The tasks hold the notes now. */
      writeDump: (id: string, added: number) =>
        sql`UPDATE dumps SET added = ${added}, text = '' WHERE id = ${id}`.pipe(
          Effect.orDie,
          Effect.asVoid,
        ),

      /** Records that a session gets a suggestion for its first task. Those of earlier sessions are of no use any more. */
      claimNext: (sessionId: string, createdAt: number) =>
        Effect.andThen(
          Effect.orDie(sql`DELETE FROM next`),
          insert("next", { sessionId, taskId: null, createdAt }),
        ),
      undecidedNext: first(
        Schema.Struct({ sessionId: Schema.String }),
        sql`SELECT sessionId FROM next WHERE taskId IS NULL`,
      ),
      writeNext: ({ sessionId, taskId }: NextTask) =>
        first(
          NextTask,
          sql`UPDATE next SET ${set({ taskId })} WHERE sessionId = ${sessionId} RETURNING sessionId, taskId`,
        ),
      /** Drops the suggestion, or the plan to make one. */
      deleteNext: (sessionId: string) =>
        sql`DELETE FROM next WHERE sessionId = ${sessionId}`.pipe(Effect.orDie, Effect.asVoid),
      next: (sessionId: string) =>
        first(
          NextTask,
          sql`SELECT sessionId, taskId FROM next WHERE sessionId = ${sessionId} AND taskId IS NOT NULL`,
        ),

      /**
       * When the coach next has something to do, or null: an unwritten hype, a task to size, to time or to suggest, notes to split, an agent's change to check, a session to wrap up or to stop, a timer to
       * fire (those only have a time while a session is active).
       */
      nextDue: first(
        Schema.Struct({ at: Schema.NullOr(Schema.Finite) }),
        // Not a UNION: Durable Objects allow only five SELECTs in one.
        sql`SELECT MIN(column1) AS at FROM (VALUES
          ((SELECT MIN(createdAt) FROM hypes WHERE message IS NULL)),
          ((SELECT MIN(createdAt) FROM sizes WHERE minutes IS NULL)),
          ((SELECT MIN(checkAt) FROM timings)),
          ((SELECT MIN(createdAt) FROM dumps WHERE added IS NULL)),
          ((SELECT MIN(createdAt) FROM next WHERE taskId IS NULL)),
          ((SELECT MIN(at) FROM changes WHERE risk = 'unchecked')),
          ((SELECT MIN(endedAt) FROM sessions WHERE status = 'wrapping_up')),
          ((SELECT MIN(maxEndsAt) FROM sessions WHERE status = 'active')),
          ((SELECT MIN(nextFireAt) FROM timers)))`,
      ).pipe(Effect.map((row) => row?.at ?? null)),

      changes: (limit: number) =>
        rows(ChangeRow, sql`SELECT * FROM changes ORDER BY rowid DESC LIMIT ${limit}`),
      change: (id: string) => first(ChangeRow, sql`SELECT * FROM changes WHERE id = ${id}`),
      insertChange: (change: StoredChange) =>
        Effect.andThen(
          insert("changes", encodeChange(change)),
          sql`DELETE FROM changes WHERE rowid <= (SELECT MAX(rowid) FROM changes) - ${CHANGES_KEPT}`,
        ).pipe(Effect.orDie, Effect.asVoid),
      uncheckedChanges: rows(ChangeRow, sql`SELECT * FROM changes WHERE risk = 'unchecked'`),
      writeRisk: (id: string, risk: ChangeRisk | null) =>
        first(ChangeRow, sql`UPDATE changes SET ${set({ risk })} WHERE id = ${id} RETURNING *`),
      markUndone: (id: string, undoneAt: number) =>
        first(ChangeRow, sql`UPDATE changes SET ${set({ undoneAt })} WHERE id = ${id} RETURNING *`),

      /** Keeps all the turns since `today` that cost tokens: the day's budget is counted from them. */
      insertTurn: (turn: TurnLogEntry, today: number) =>
        Effect.andThen(
          insert("turns", turn),
          sql`DELETE FROM turns WHERE rowid <= (SELECT MAX(rowid) FROM turns) - ${TURNS_KEPT}
            AND (at < ${today} OR inputTokens + outputTokens = 0)`,
        ).pipe(Effect.orDie, Effect.asVoid),
      turns: (limit: number) =>
        rows(TurnLogEntry, sql`SELECT * FROM turns ORDER BY at DESC, rowid DESC LIMIT ${limit}`),
      /** Input plus output tokens of every turn at or after `since`. */
      tokensSince: (since: number) =>
        first(
          Schema.Struct({ total: Schema.Finite }),
          sql`SELECT COALESCE(SUM(inputTokens + outputTokens), 0) AS total FROM turns WHERE at >= ${since}`,
        ).pipe(Effect.map((row) => row?.total ?? 0)),
    };
  }),
}) {
  static readonly layer = Layer.effect(Store, Store.make);
}
