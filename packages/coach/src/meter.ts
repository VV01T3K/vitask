import type { BudgetStatus, Trigger, TurnLogEntry } from "@vitask/protocol";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Settings } from "./config.ts";
import { Events, SharedBudget } from "./host.ts";
import { newId } from "./ids.ts";
import type { ModelError } from "./model.ts";
import { Store } from "./store.ts";

const DAY_MS = 24 * 60 * 60_000;
const MAX_ERROR_LENGTH = 500;

type Usage = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly costUsd: number | null;
  /** The model stopped at its limit. */
  readonly cutOff?: boolean;
};

/** One request to a model. */
export type Request<A extends Usage> = {
  readonly trigger: Trigger;
  /** The job it is for, logged with it. */
  readonly runId: string;
  readonly model: { readonly provider: string; readonly name: string };
  /** The most tokens it can cost. */
  readonly most: number;
  readonly ask: Effect.Effect<A, ModelError>;
};

/** Lets the coach ask its models within the day's token budgets, and logs every request. */
export class Meter extends Context.Service<Meter>()("@vitask/coach/Meter", {
  make: Effect.gen(function* () {
    const store = yield* Store;
    const events = yield* Events;
    const settings = yield* Settings;
    const shared = yield* SharedBudget;
    /** What the requests under way may cost: they are only in the log once they are answered. */
    let underWay = 0;

    /** Budgets reset at midnight UTC. */
    const today = Effect.map(Clock.currentTimeMillis, (now) => now - (now % DAY_MS));

    const budget = Effect.gen(function* (): Effect.fn.Return<BudgetStatus> {
      return {
        dailyTokenLimit: settings.dailyTokenBudget,
        tokensUsedToday: yield* store.tokensSince(yield* today),
      };
    });

    const log = Effect.fnUntraced(function* (
      { trigger, runId, model }: Request<Usage>,
      result: Pick<TurnLogEntry, "outcome"> & Partial<TurnLogEntry>,
    ) {
      const turn: TurnLogEntry = {
        id: newId("turn"),
        at: yield* Clock.currentTimeMillis,
        trigger,
        runId,
        provider: model.provider,
        model: model.name,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        costUsd: null,
        latencyMs: null,
        error: null,
        ...result,
      };
      yield* store.insertTurn(turn, yield* today);
      yield* events.publish({ type: "turn.logged", turn });
      yield* events.publish({ type: "budget.updated", budget: yield* budget });
    });

    /** Asks the model, if the workspace's budget has room for it. */
    const spend = Effect.fn("Meter.spend")(function* <A extends Usage>(
      request: Request<A>,
    ): Effect.fn.Return<A | "failed" | "no budget"> {
      const { most } = request;
      const { tokensUsedToday, dailyTokenLimit } = yield* budget;
      if (tokensUsedToday + underWay + most > dailyTokenLimit) {
        yield* log(request, { outcome: "budget_exhausted", costUsd: 0 });
        return "no budget";
      }
      underWay += most;
      return yield* ask(request).pipe(Effect.ensuring(Effect.sync(() => void (underWay -= most))));
    });

    /** Asks the model, if the budget that all workspaces share has room for it. */
    const ask = Effect.fnUntraced(function* <A extends Usage>(
      request: Request<A>,
    ): Effect.fn.Return<A | "failed" | "no budget"> {
      const { most } = request;
      const reservation = yield* Effect.result(shared.reserve(most));
      if (reservation._tag === "Failure") {
        const error = reservation.failure.message;
        yield* log(request, { outcome: "budget_exhausted", costUsd: 0, error });
        return "no budget";
      }
      const reserved = reservation.success;
      const startedAt = yield* Clock.currentTimeMillis;
      const result = yield* request.ask.pipe(
        Effect.timeoutOption(settings.modelTimeoutMs),
        Effect.result,
      );
      const latencyMs = (yield* Clock.currentTimeMillis) - startedAt;
      if (result._tag === "Failure") {
        yield* reserved.giveBack(most);
        const error = result.failure.message.slice(0, MAX_ERROR_LENGTH);
        yield* log(request, { outcome: "error", latencyMs, error });
        return "failed";
      }
      if (result.success._tag === "None") {
        // The provider may still have done the work, so nothing is given back.
        const error = `No answer in ${settings.modelTimeoutMs} ms`;
        yield* log(request, { outcome: "error", latencyMs, error });
        return "failed";
      }
      const answer = result.success.value;
      const { inputTokens, outputTokens, cacheReadTokens, costUsd } = answer;
      yield* reserved.giveBack(most - inputTokens - outputTokens);
      yield* log(request, {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        costUsd,
        latencyMs,
        outcome: answer.cutOff ? "length" : "ok",
      });
      return answer;
    });

    return { budget, spend };
  }),
}) {
  static readonly layer = Layer.effect(Meter, Meter.make);
}
