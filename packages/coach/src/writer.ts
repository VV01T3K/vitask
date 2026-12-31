import type { TextSource, Trigger } from "@vitask/protocol";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Meter } from "./meter.ts";
import { type Answer, Models } from "./model.ts";

const MAX_TOKENS = 600;

/** The most tokens a request can cost: usually about four characters make a token, in the worst case one does. */
const mostTokens = (system: string, prompt: string, maxTokens: number) =>
  system.length + prompt.length + maxTokens;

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
  readonly maxTokens?: number;
};

/** A text for the user. */
export type TextAssignment = Assignment & {
  /** Used when the model gives nothing usable. */
  readonly fallback: string;
};

export type Written = { readonly text: string; readonly source: TextSource };

/** Asks the models for the coach's texts. */
export class Writer extends Context.Service<Writer>()("@vitask/coach/Writer", {
  make: Effect.gen(function* () {
    const meter = yield* Meter;
    const models = yield* Models;

    /** The first answer that `read` can use; undefined over budget, or when no model gives one. */
    const ask = Effect.fn("Writer.ask")(function* <A>(
      assignment: Assignment,
      read: (answer: Answer) => A | undefined,
    ): Effect.fn.Return<A | undefined> {
      const { trigger, runId, system, prompt, maxTokens = MAX_TOKENS } = assignment;
      for (const model of models) {
        const answer = yield* meter.spend({
          trigger,
          runId,
          model,
          most: mostTokens(system, prompt, maxTokens),
          // Not before the budget has room for it.
          ask: Effect.suspend(() => model.ask({ system, prompt, maxTokens })),
        });
        if (answer === "no budget") break;
        if (answer === "failed") continue;
        const usable = read(answer);
        if (usable !== undefined) return usable;
      }
      return undefined;
    });

    /** Always gives a text: when there is no answer, it is the fallback. */
    const write = Effect.fn("Writer.write")(function* (
      assignment: TextAssignment,
    ): Effect.fn.Return<Written> {
      const text = yield* ask(
        assignment,
        (answer) => undash(unquote(answer.text.trim())) || undefined,
      );
      return text === undefined
        ? { text: assignment.fallback, source: "fallback" }
        : { text, source: "ai" };
    });

    return { ask, write };
  }),
}) {
  static readonly layer = Layer.effect(Writer, Writer.make);
}
