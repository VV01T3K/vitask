import type { BudgetStatus, TextSource, Trigger, TurnLogEntry } from "@vitask/protocol";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Settings } from "./config.ts";
import { Events, SharedBudget } from "./host.ts";
import { newId } from "./ids.ts";
import { type LanguageModel, Models } from "./model.ts";
import { Store } from "./store.ts";

const DAY_MS = 24 * 60 * 60_000;
const MAX_TOKENS = 600;
const MAX_ERROR_LENGTH = 500;

/** The most tokens a request can cost: usually about four characters make a token, in the worst case one does. */
const mostTokens = (system: string, prompt: string) => system.length + prompt.length + MAX_TOKENS;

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
    const models = yield* Models;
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
      assignment: Assignment,
      model: LanguageModel,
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
      yield* store.insertTurn(turn, yield* today);
      yield* events.publish({ type: "turn.logged", turn });
      yield* events.publish({ type: "budget.updated", budget: yield* budget });
    });

    /** Always gives a text: over budget, or when no model gives a usable answer, it is the fallback. */
    const write = Effect.fn("Writer.write")(function* (
      assignment: Assignment,
    ): Effect.fn.Return<Written> {
      for (const model of models) {
        const text = yield* attempt(assignment, model);
        if (text === undefined) break;
        if (text !== "") return { text, source: "ai" };
      }
      return { text: assignment.fallback, source: "fallback" };
    });

    /** Asks one model, within the workspace's budget. No answer is an empty text, no budget is none at all. */
    const attempt = Effect.fnUntraced(function* (assignment: Assignment, model: LanguageModel) {
      const most = mostTokens(assignment.system, assignment.prompt);
      const { tokensUsedToday, dailyTokenLimit } = yield* budget;
      if (tokensUsedToday + underWay + most > dailyTokenLimit) {
        yield* log(assignment, model, { outcome: "budget_exhausted", costUsd: 0 });
        return undefined;
      }
      underWay += most;
      return yield* ask(assignment, model, most).pipe(
        Effect.ensuring(Effect.sync(() => void (underWay -= most))),
      );
    });

    /** Asks one model, within the budget that all workspaces share. */
    const ask = Effect.fnUntraced(function* (
      assignment: Assignment,
      model: LanguageModel,
      most: number,
    ) {
      if (!(yield* shared.reserve(most))) {
        const error = "The app's AI budget for today is spent.";
        yield* log(assignment, model, { outcome: "budget_exhausted", costUsd: 0, error });
        return undefined;
      }
      const { system, prompt } = assignment;
      const startedAt = yield* Clock.currentTimeMillis;
      const result = yield* model
        .ask({ system, prompt, maxTokens: MAX_TOKENS })
        .pipe(Effect.timeoutOption(settings.modelTimeoutMs), Effect.result);
      const latencyMs = (yield* Clock.currentTimeMillis) - startedAt;
      if (result._tag === "Failure") {
        yield* shared.giveBack(most);
        const error = result.failure.message.slice(0, MAX_ERROR_LENGTH);
        yield* log(assignment, model, { outcome: "error", latencyMs, error });
        return "";
      }
      if (result.success._tag === "None") {
        // The provider may still have done the work, so nothing is given back.
        const error = `No answer in ${settings.modelTimeoutMs} ms`;
        yield* log(assignment, model, { outcome: "error", latencyMs, error });
        return "";
      }
      const { text, cutOff, ...usage } = result.success.value;
      yield* shared.giveBack(most - usage.inputTokens - usage.outputTokens);
      yield* log(assignment, model, { ...usage, latencyMs, outcome: cutOff ? "length" : "ok" });
      return undash(unquote(text.trim()));
    });

    return { budget, write };
  }),
}) {
  static readonly layer = Layer.effect(Writer, Writer.make);
}
