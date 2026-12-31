import {
  BaseEvaluateAdapter,
  decide,
  type EvaluateAdapter,
  type EvaluateResult,
  type WireAnswer,
  type WireQuestion,
} from "@tanstack/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { askProvider, type ModelError } from "./model.ts";

type Questions = Record<string, WireQuestion>;

/**
 * A decision model, such as Cloudflare's Clef or TypeSafe's Jev. It writes no text: it answers typed questions about a
 * state, with how sure it is of each answer.
 */
export type Decider = {
  readonly provider: string;
  readonly name: string;
  readonly decide: <Q extends Questions>(
    state: object,
    questions: Q,
  ) => Effect.Effect<Decision<Q>, ModelError>;
};

export type Decision<Q extends Questions> = {
  readonly answers: Omit<EvaluateResult<Q>, "meta">;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly costUsd: number | null;
};

/** The coach's decision model. Without one it works as before and suggests nothing. */
export const Decisions = Context.Reference<Decider | null>("@vitask/coach/Decisions", {
  defaultValue: () => null,
});

const Answered = Schema.Struct({
  answers: Schema.Record(
    Schema.String,
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("noul"), noul: Schema.Finite }),
      Schema.Struct({
        type: Schema.Literal("choice"),
        choice: Schema.String,
        probabilities: Schema.Record(Schema.String, Schema.Finite),
        confidence: Schema.Finite,
      }),
      Schema.Struct({
        type: Schema.Literal("score"),
        score: Schema.Finite,
        legend: Schema.Record(Schema.String, Schema.String),
        probabilities: Schema.Record(Schema.String, Schema.Finite),
        confidence: Schema.Finite,
      }),
    ]),
  ),
  usage: Schema.Struct({ input_tokens: Schema.Finite, output_tokens: Schema.Finite }),
});
type Answered = typeof Answered.Type;

/** Cloudflare's API puts every answer in an envelope; TypeSafe and the ones like it do not. */
const Body = Schema.Union([Schema.Struct({ result: Answered }), Answered]);
const decodeBody = Schema.decodeUnknownPromise(Schema.fromJsonString(Body));

type Ask = (
  state: unknown,
  questions: Questions,
  signal: AbortSignal | undefined,
) => Answered | Promise<Answered>;

class Adapter extends BaseEvaluateAdapter<string, Record<string, unknown>> {
  constructor(
    readonly name: string,
    model: string,
    private readonly ask: Ask,
  ) {
    super({}, model);
  }

  override async evaluate({
    state,
    questions,
    abortSignal,
  }: Parameters<EvaluateAdapter["evaluate"]>[0]) {
    const { answers, usage } = await this.ask(state, questions, abortSignal);
    return {
      model: this.model,
      answers: answers as Record<string, WireAnswer>,
      usage: {
        promptTokens: usage.input_tokens,
        completionTokens: usage.output_tokens,
        totalTokens: usage.input_tokens + usage.output_tokens,
      },
    };
  }
}

function decider(
  options: { provider: string; key: string; name: string; inputPrice?: number | undefined },
  ask: Ask,
): Decider {
  const { provider, key, name, inputPrice } = options;
  const adapter = new Adapter(provider, name, ask);
  return {
    provider,
    name,
    decide: (state, questions) =>
      askProvider({ name: provider, key }, (signal) =>
        decide({ adapter, state, questions, abortSignal: signal, debug: false }),
      ).pipe(
        Effect.map(({ meta, ...answers }) => ({
          answers: answers as Omit<EvaluateResult<typeof questions>, "meta">,
          inputTokens: meta.usage.promptTokens,
          outputTokens: meta.usage.completionTokens,
          cacheReadTokens: 0,
          costUsd:
            inputPrice === undefined ? null : (meta.usage.promptTokens * inputPrice) / 1_000_000,
        })),
      ),
  };
}

export type DecisionProvider = {
  /** Shown with the model in the activity log. */
  readonly name: string;
  /** The full address that takes the questions. */
  readonly url: string;
  readonly key: string;
  readonly model: string;
  /** In USD per million input tokens; output is free. */
  readonly price?: number | undefined;
};

/** A model behind the API that TypeSafe made for Jev, which Clef speaks too. */
export const remoteDecider = ({ name, url, key, model, price }: DecisionProvider): Decider =>
  decider(
    { provider: name, key, name: model, inputPrice: price },
    async (state, questions, signal) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, state, questions }),
        ...(signal ? { signal } : {}),
      });
      const body = await response.text();
      if (!response.ok)
        throw Object.assign(new Error(`${response.status} ${body.slice(0, 300)}`), {
          status: response.status,
        });
      const answered = await decodeBody(body);
      return "result" in answered ? answered.result : answered;
    },
  );

/** A decider that answers from a function, for tests. */
export const scriptedDecider = (
  answer: (state: unknown, questions: Questions) => Answered["answers"],
): Decider =>
  decider({ provider: "faux", key: "", name: "scripted", inputPrice: 0 }, (state, questions) => ({
    answers: answer(state, questions),
    usage: { input_tokens: 100, output_tokens: 0 },
  }));
