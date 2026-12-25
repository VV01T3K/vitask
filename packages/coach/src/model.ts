import { chat } from "@tanstack/ai";
import { createGroqText } from "@tanstack/ai-groq";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export type Question = {
  readonly system: string;
  readonly prompt: string;
  readonly maxTokens: number;
};

export type Answer = {
  readonly text: string;
  /** The model stopped at `maxTokens`. */
  readonly cutOff: boolean;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly costUsd: number | null;
};

export class ModelError extends Data.TaggedError("ModelError")<{ readonly message: string }> {}

/** The language model that writes the coach's texts. */
export class Model extends Context.Service<
  Model,
  {
    readonly provider: string;
    readonly name: string;
    readonly ask: (question: Question) => Effect.Effect<Answer, ModelError>;
  }
>()("@vitask/coach/Model") {}

/** Groq names the deployer's account (`org_...`) in its error bodies. */
const ACCOUNT_ID = /\borg_[A-Za-z0-9]+/g;

/** Provider error text that visitors, logs and reports may see: the reason, without the deployer's account id. */
export function redactAccount(text: string): string {
  return text.replace(ACCOUNT_ID, "org_[redacted]");
}

/**
 * Groq's models this app uses, with their prices in USD per million tokens (console.groq.com/docs/models, 2026-12-25).
 * Groq reports no cost per request. Cached input is counted at the full price, so the logged cost is an upper bound.
 */
const GROQ_PRICES = {
  "openai/gpt-oss-120b": { input: 0.33, output: 0.71 },
  "openai/gpt-oss-20b": { input: 0.17, output: 0.36 },
  "qwen/qwen3.8-27b": { input: 0.8, output: 4 },
} as const;

export type GroqModel = keyof typeof GROQ_PRICES;
export const GROQ_MODELS = Object.keys(GROQ_PRICES) as readonly GroqModel[];

export function isGroqModel(name: string): name is GroqModel {
  return Object.hasOwn(GROQ_PRICES, name);
}

export const groq = (options: {
  readonly model: GroqModel;
  readonly apiKey: string;
  /** Another address for the API, such as a stand-in server in tests. */
  readonly baseUrl?: string | undefined;
}): Model["Service"] => {
  const price = GROQ_PRICES[options.model];
  const adapter = createGroqText(
    options.model,
    options.apiKey,
    options.baseUrl ? { baseURL: options.baseUrl } : {},
  );
  return {
    provider: "groq",
    name: options.model,
    ask: Effect.fn("Model.ask")(function* (question) {
      let finish: Finish | undefined;
      const { text } = yield* Effect.tryPromise({
        try: (signal) => {
          const abortController = new AbortController();
          signal.addEventListener("abort", () => abortController.abort(signal.reason));
          return chat({
            adapter,
            systemPrompts: [question.system],
            messages: [{ role: "user", content: question.prompt }],
            // Only names the run in TanStack's events; nothing is kept between questions.
            threadId: crypto.randomUUID(),
            modelOptions: {
              max_completion_tokens: question.maxTokens,
              // Qwen writes its reasoning into the answer unless told not to; the gpt-oss models refuse this option.
              ...(options.model.startsWith("qwen/") ? { reasoning_format: "hidden" } : {}),
            },
            reasoning: "low",
            stream: false,
            abortController,
            middleware: [{ name: "usage", onFinish: (_, info) => void (finish = info) }],
          });
        },
        catch: (error) =>
          new ModelError({
            message: redactAccount(error instanceof Error ? error.message : String(error)),
          }),
      });
      const usage = tokens(finish);
      return {
        text,
        cutOff: finish?.finishReason === "length",
        ...usage,
        costUsd: (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1_000_000,
      };
    }),
  };
};

type Finish = {
  readonly finishReason: string | null;
  readonly usage?:
    | {
        readonly promptTokens: number;
        readonly completionTokens: number;
        readonly promptTokensDetails?: { readonly cachedTokens?: number };
      }
    | undefined;
};

const tokens = (finish: Finish | undefined) => ({
  inputTokens: finish?.usage?.promptTokens ?? 0,
  outputTokens: finish?.usage?.completionTokens ?? 0,
  cacheReadTokens: finish?.usage?.promptTokensDetails?.cachedTokens ?? 0,
});

/** A model that answers from a function, for tests and the faux evals; a thrown or failed answer is a `ModelError`. */
export const scripted = (
  answer: (question: Question) => string | ModelError,
  name = "scripted",
): Model["Service"] => ({
  provider: "faux",
  name,
  ask: (question) => {
    const text = answer(question);
    if (typeof text !== "string") return Effect.fail(text);
    return Effect.succeed({
      text,
      cutOff: false,
      // About four characters per token, enough for budgets and reports.
      inputTokens: Math.ceil((question.system.length + question.prompt.length) / 4),
      outputTokens: Math.ceil(text.length / 4),
      cacheReadTokens: 0,
      costUsd: 0,
    });
  },
});

export const layerModel = (model: Model["Service"]) => Layer.succeed(Model, model);
