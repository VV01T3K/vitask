import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import type { ServerEvent } from "@vitask/protocol";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import {
  Alarm,
  Coach,
  type CoachSettings,
  type Decider,
  Decisions,
  DEFAULT_SETTINGS,
  Events,
  type LanguageModel,
  layerInProcess,
  layerModel,
  type ModelError,
  type Question,
  scripted,
  Settings,
  SharedBudget,
  Store,
} from "../src/index.ts";

/** What the model was asked, what the clients saw, and answers queued ahead of the canned ones. */
export class Probe {
  readonly events: ServerEvent[] = [];
  readonly questions: Question[] = [];
  readonly answers: (string | ModelError)[] = [];

  of<T extends ServerEvent["type"]>(type: T) {
    return this.events.filter((event): event is Extract<ServerEvent, { type: T }> => {
      return event.type === type;
    });
  }
}

const canned = ({ system }: Question) => {
  if (system.includes("micro celebration")) return "Hype: nailed it.";
  if (system.includes("wellbeing and healthy habits")) return "Nudge: sip some water.";
  if (system.includes("summarizing a user's focus session"))
    return "Debrief: a calm, solid session.";
  throw new Error(`unexpected prompt: ${system.slice(0, 80)}`);
};

/** Time starts here, so dates are ordinary and the day's budget window is known. */
export const START = Date.UTC(2026, 0, 5, 9);

type Options = {
  readonly settings?: Partial<CoachSettings>;
  readonly shared?: typeof SharedBudget.Service;
  /** Models to ask when the first one gives nothing. */
  readonly next?: readonly LanguageModel[];
  readonly decider?: Decider;
  /** Seconds the model takes to answer. */
  readonly modelSeconds?: number;
  /** A database file, to open the same workspace again. */
  readonly filename?: string;
};

/** Services of a coach on a fresh in-memory database, a scripted model and the test clock. */
export function layerTest(probe: Probe, options: Options = {}) {
  const model = scripted((question) => {
    probe.questions.push(question);
    return probe.answers.shift() ?? canned(question);
  });
  return Coach.layer.pipe(
    Layer.provideMerge(SqliteClient.layer({ filename: options.filename ?? ":memory:" })),
    Layer.provide(
      layerModel(
        {
          ...model,
          ask: (question) =>
            Effect.delay(model.ask(question), `${options.modelSeconds ?? 0} seconds`),
        },
        ...(options.next ?? []),
      ),
    ),
    Layer.provide(
      Layer.succeed(Events, {
        publish: (event) => Effect.sync(() => void probe.events.push(event)),
      }),
    ),
    Layer.provide(Layer.succeed(Settings, { ...DEFAULT_SETTINGS, ...options.settings })),
    Layer.provide(options.decider ? Layer.succeed(Decisions, options.decider) : Layer.empty),
    Layer.provide(options.shared ? Layer.succeed(SharedBudget, options.shared) : Layer.empty),
  );
}

type Body<E> = (probe: Probe) => Effect.Effect<void, E, Coach | Store | Scope.Scope>;

const run = <E>(effect: Effect.Effect<void, E, Scope.Scope>) =>
  Effect.runPromise(
    TestClock.setTime(START).pipe(
      Effect.andThen(effect),
      Effect.scoped,
      Effect.provide(TestClock.layer()),
    ),
  );

/** Runs a test against a coach whose alarm goes off by itself; `TestClock.adjust` moves time. */
export const withCoach =
  <E>(body: Body<E>, options?: Options) =>
  () => {
    const probe = new Probe();
    return run(
      Effect.suspend(() => body(probe)).pipe(
        Effect.provide(layerInProcess(layerTest(probe, options))),
      ),
    );
  };

/** A coach whose alarm only records its time, for tests that play the host. */
export const layerDeadAlarm = (times: (number | null)[]) =>
  Layer.succeed(Alarm, { set: (at) => Effect.sync(() => void times.push(at)) });

export { run };
