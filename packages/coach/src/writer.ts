import type { TextSource, Trigger } from "@vitask/protocol";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Meter } from "./meter.ts";
import { Models } from "./model.ts";

const MAX_TOKENS = 600;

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

/** Asks the models for the coach's texts. */
export class Writer extends Context.Service<Writer>()("@vitask/coach/Writer", {
  make: Effect.gen(function* () {
    const meter = yield* Meter;
    const models = yield* Models;

    /** Always gives a text: over budget, or when no model gives a usable answer, it is the fallback. */
    const write = Effect.fn("Writer.write")(function* (
      assignment: Assignment,
    ): Effect.fn.Return<Written> {
      const { trigger, runId, system, prompt } = assignment;
      for (const model of models) {
        const answer = yield* meter.spend({
          trigger,
          runId,
          model,
          most: mostTokens(system, prompt),
          // Not before the budget has room for it.
          ask: Effect.suspend(() => model.ask({ system, prompt, maxTokens: MAX_TOKENS })),
        });
        if (answer === "no budget") break;
        if (answer === "failed") continue;
        const text = undash(unquote(answer.text.trim()));
        if (text !== "") return { text, source: "ai" };
      }
      return { text: assignment.fallback, source: "fallback" };
    });

    return { write };
  }),
}) {
  static readonly layer = Layer.effect(Writer, Writer.make);
}
