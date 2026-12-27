import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import { Coach } from "./coach.ts";
import { Alarm } from "./host.ts";

/** A coach in a plain process, for tests and evals: the alarm is a sleeping fiber, so nothing survives the process. */
export const layerInProcess = <A, E, R>(coach: Layer.Layer<A | Coach, E, R | Alarm>) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const sleeping = yield* FiberHandle.make();
      const wakes = yield* FiberSet.make();
      const oneAtATime = yield* Semaphore.make(1);
      let wake: Effect.Effect<void> = Effect.void;
      // Forked with the services of the host: the alarm is set inside a transaction, which is over when it goes off.
      const sleep = yield* FiberHandle.runtime(sleeping)();
      const alarm = Layer.succeed(Alarm, {
        set: (at) =>
          at === null
            ? FiberHandle.clear(sleeping)
            : Effect.sync(() => {
                sleep(
                  Clock.currentTimeMillis.pipe(
                    Effect.flatMap((now) => Effect.sleep(Math.max(0, at - now))),
                    // In a fiber of its own: the wake sets the next alarm, which replaces this one.
                    Effect.andThen(
                      FiberSet.run(wakes, oneAtATime.withPermit(Effect.suspend(() => wake))),
                    ),
                  ),
                );
              }),
      });
      const wired = Layer.effectDiscard(
        Effect.map(Coach, (built) => {
          wake = built.wake;
        }),
      );
      return wired.pipe(Layer.provideMerge(coach), Layer.provide(alarm));
    }),
  );
