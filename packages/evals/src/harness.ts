import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import {
  Coach,
  DEFAULT_SETTINGS,
  Events,
  type LanguageModel,
  layerInProcess,
  layerModel,
  Settings,
  Store,
} from "@vitask/coach";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import type { CaseRun, Drive, EvalCase } from "./types.ts";

export type RunOptions = {
  readonly model: LanguageModel;
  /** Overall limit for one case, rate-limit waits included. */
  readonly timeoutMs?: number | undefined;
};

export type CaseOutcome = {
  readonly run: CaseRun | null;
  readonly failures: string[];
  readonly durationMs: number;
  readonly error: string | null;
};

class CaseError extends Data.TaggedError("CaseError")<{ readonly message: string }> {}

const layerCoach = (model: LanguageModel) =>
  layerInProcess(Coach.layer).pipe(
    Layer.provide([
      SqliteClient.layer({ filename: ":memory:" }),
      layerModel(model),
      Layer.succeed(Events, { publish: () => Effect.void }),
      Layer.succeed(Settings, {
        ...DEFAULT_SETTINGS,
        minTimerIntervalSeconds: 0,
        // The rate limiter (ratelimit.ts) may hold a request back for a while; that is not the model being slow.
        modelTimeoutMs: 120_000,
      }),
    ]),
  );

/** Asks until there is an answer; the case's own timeout ends the wait. */
const waitFor = <A>(probe: Effect.Effect<A | undefined>): Effect.Effect<A> =>
  Effect.flatMap(probe, (value) =>
    value === undefined
      ? Effect.andThen(
          Effect.sleep(50),
          Effect.suspend(() => waitFor(probe)),
        )
      : Effect.succeed(value),
  );

const createTask = Effect.fnUntraced(function* (title: string) {
  return (yield* (yield* Coach).createTask({ title })).id;
});

/** Makes the coach write the case's text the way a user would. */
const act = Effect.fnUntraced(function* (drive: Drive, ids: CaseRun["ids"]) {
  const coach = yield* Coach;
  const store = yield* Store;
  switch (drive.kind) {
    case "hype": {
      const id = ids[drive.task];
      if (!id) return yield* new CaseError({ message: `unknown task key ${drive.task}` });
      yield* coach.updateTask(id, { status: "done" });
      const hype = yield* waitFor(
        Effect.map(store.hype(id), (found) => (found?.message ? found : undefined)),
      );
      return { text: hype.message ?? "", source: hype.source };
    }
    case "nudge": {
      for (const timer of yield* store.timers) yield* coach.deleteTimer(timer.id);
      const timer = yield* coach.createTimer({ ...drive.timer, intervalSeconds: 1 });
      const session = yield* coach.startSession();
      const nudge = yield* waitFor(Effect.map(store.nudges(session.id), (nudges) => nudges[0]));
      yield* coach.deleteTimer(timer.id);
      return { text: nudge.message, source: nudge.source };
    }
    case "wrapup": {
      yield* seedSession(drive);
      const ended = yield* coach.endSession(Number.POSITIVE_INFINITY);
      return { text: ended.debrief ?? "", source: ended.debriefSource };
    }
  }
});

/** A session that already ran `focusMinutes` with this history, written straight into the store. */
const seedSession = Effect.fnUntraced(function* (drive: Extract<Drive, { kind: "wrapup" }>) {
  const store = yield* Store;
  const now = Date.now();
  const startedAt = now - drive.focusMinutes * 60_000;
  const sessionId = "session_eval";
  yield* store.insertSession({
    id: sessionId,
    status: "active",
    startedAt,
    endedAt: null,
    endReason: null,
    maxEndsAt: now + 3_600_000,
    debrief: null,
    debriefSource: null,
  });
  for (const [index, title] of drive.completed.entries()) {
    const share = (index + 1) / (drive.completed.length + 1);
    yield* store.updateTask(yield* createTask(title), {
      status: "done",
      completedAt: Math.round(startedAt + share * (now - startedAt)),
    });
  }
  for (const title of drive.open) yield* createTask(title);
  for (const [index, timerLabel] of drive.breaks.entries())
    yield* store.insertNudge({
      id: `nudge_eval_${index}`,
      sessionId,
      timerId: `timer_eval_${index}`,
      timerLabel,
      message: "Take a short break.",
      source: "ai",
      firedAt: startedAt + (index + 1) * 600_000,
    });
});

const runInside = Effect.fnUntraced(function* (testCase: EvalCase) {
  const ids: Record<string, string> = {};
  for (const task of testCase.tasks ?? []) ids[task.key] = yield* createTask(task.title);
  const written = yield* act(testCase.drive, ids);
  const store = yield* Store;
  return { ids, tasks: yield* store.tasks, ...written, turns: yield* store.turns(500) };
});

/** Runs one case against the real coach on an in-memory database: the code the Durable Object runs. */
export async function runCase(testCase: EvalCase, options: RunOptions): Promise<CaseOutcome> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? 300_000;
  const exit = await Effect.runPromiseExit(
    runInside(testCase).pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.fail(
            new CaseError({ message: `case ${testCase.id} timed out after ${timeoutMs} ms` }),
          ),
      }),
      Effect.provide(layerCoach(options.model)),
    ),
  );
  const durationMs = Date.now() - started;
  if (Exit.isFailure(exit))
    return { run: null, failures: [], durationMs, error: Cause.pretty(exit.cause) };

  const run: CaseRun = exit.value;
  const failures = run.turns
    .filter((turn) => turn.outcome !== "ok")
    .map((turn) => `model request failed: ${turn.outcome} ${turn.error ?? ""}`.trim());
  for (const check of testCase.checks) {
    const failure = check.run(run);
    if (failure !== undefined) failures.push(`${check.name}: ${failure}`);
  }
  return { run, failures, durationMs, error: null };
}
