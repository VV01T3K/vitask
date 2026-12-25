import type { BudgetStatus, TextSource, Trigger, TurnLogEntry } from "@vitask/protocol";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Settings } from "./config.ts";
import { Events } from "./host.ts";
import { newId } from "./ids.ts";
import { Model, ModelError } from "./model.ts";
import { Store } from "./store.ts";

const DAY_MS = 24 * 60 * 60_000;
const MAX_TOKENS = 600;
const MAX_ERROR_LENGTH = 500;

/** Models sometimes wrap a one-liner in quotes despite being told not to. */
function unquote(text: string): string {
  const match = /^["“'](.*)["”']$/s.exec(text);
  return match?.[1]?.trim() ?? text;
}

/** v1's house style bans em dashes and spaced hyphens; models still emit them, so they become commas. */
function undash(text: string): string {
  return text.replace(/\s*[—–]\s*/g, ", ").replace(/\s+-\s+/g, ", ");
}

export type Assignment = {
  readonly trigger: Trigger;
  /** The job the text is for, logged with the request. */
  readonly runId: string;
  readonly system: string;
  readonly prompt: string;
  /** Used when the model gives nothing usable. */
  readonly fallback: string;
};

export type Written = { readonly text: string; readonly source: TextSource };

/** Asks the model for the coach's texts, within the day's token budget, and logs every request. */
export class Writer extends Context.Service<Writer>()("@vitask/coach/Writer", {
  make: Effect.gen(function* () {
    const store = yield* Store;
    const events = yield* Events;
    const model = yield* Model;
    const settings = yield* Settings;

    const budget = Effect.gen(function* (): Effect.fn.Return<BudgetStatus> {
      const now = yield* Clock.currentTimeMillis;
      return {
        dailyTokenLimit: settings.dailyTokenBudget,
        // Budgets reset at midnight UTC.
        tokensUsedToday: yield* store.tokensSince(now - (now % DAY_MS)),
      };
    });

    const log = Effect.fnUntraced(function* (
      assignment: Assignment,
      result: Pick<TurnLogEntry, "outcome"> & Partial<TurnLogEntry>,
    ) {
      const turn: TurnLogEntry = {
        id: newId("turn"),
        at: yield* Clock.currentTimeMillis,
        trigger: assignment.trigger,
        runId: assignment.runId,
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
      yield* store.insertTurn(turn);
      yield* events.publish({ type: "turn.logged", turn });
      yield* events.publish({ type: "budget.updated", budget: yield* budget });
    });

    /** Always gives a text: over budget, on a provider error or an empty answer it is the fallback. */
    const write = Effect.fn("Writer.write")(function* (
      assignment: Assignment,
    ): Effect.fn.Return<Written> {
      const fallback: Written = { text: assignment.fallback, source: "fallback" };
      const { tokensUsedToday, dailyTokenLimit } = yield* budget;
      if (tokensUsedToday >= dailyTokenLimit) {
        yield* log(assignment, { outcome: "budget_exhausted", costUsd: 0 });
        return fallback;
      }
      const startedAt = yield* Clock.currentTimeMillis;
      const { system, prompt } = assignment;
      const result = yield* model.ask({ system, prompt, maxTokens: MAX_TOKENS }).pipe(
        Effect.timeoutOrElse({
          duration: settings.modelTimeoutMs,
          orElse: () =>
            Effect.fail(new ModelError({ message: `No answer in ${settings.modelTimeoutMs} ms` })),
        }),
        Effect.result,
      );
      const latencyMs = (yield* Clock.currentTimeMillis) - startedAt;
      if (result._tag === "Failure") {
        const error = result.failure.message.slice(0, MAX_ERROR_LENGTH);
        yield* log(assignment, { outcome: "error", latencyMs, error });
        return fallback;
      }
      const { text, cutOff, ...usage } = result.success;
      yield* log(assignment, { ...usage, latencyMs, outcome: cutOff ? "length" : "ok" });
      const clean = undash(unquote(text.trim()));
      return clean === "" ? fallback : { text: clean, source: "ai" };
    });

    return { budget, write };
  }),
}) {
  static readonly layer = Layer.effect(Writer, Writer.make);
}
