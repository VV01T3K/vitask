import { chat } from "@tanstack/ai";
import { openaiCompatibleText } from "@tanstack/ai-openai/compatible";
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

/** `message` is for everyone; what the provider wrote goes to the server log only. */
export class ModelError extends Data.TaggedError("ModelError")<{ readonly message: string }> {}

/** A language model at one provider. */
export type LanguageModel = {
  readonly provider: string;
  readonly name: string;
  readonly ask: (question: Question) => Effect.Effect<Answer, ModelError>;
};

/** The models that write the coach's texts: the first is asked, and the next one only when that gives nothing. */
export class Models extends Context.Service<Models, readonly LanguageModel[]>()(
  "@vitask/coach/Models",
) {}

/**
 * Sends a request to a provider. When it fails, visitors learn only the status: the provider's own words may name the
 * deployer's account, or even quote the key. They go to the server log, without the key.
 */
export const askProvider = <A>(
  { name, key }: { readonly name: string; readonly key: string },
  send: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, ModelError> =>
  Effect.tryPromise({ try: send, catch: (error) => error }).pipe(
    Effect.catch((error) => {
      const text = error instanceof Error ? error.message : String(error);
      const reason = key ? text.replaceAll(key, "[key]") : text;
      const status = (error as { status?: unknown } | null)?.status;
      const message =
        typeof status === "number"
          ? `The provider answered with error ${status}.`
          : "The provider gave no usable answer.";
      return Effect.andThen(
        Effect.logWarning(`The AI provider ${name} failed: ${reason}`),
        Effect.fail(new ModelError({ message })),
      );
    }),
  );

/** In USD per million tokens. */
type Price = { readonly input: number; readonly output: number };

/** A model at any provider that speaks OpenAI's chat completions API, which nearly all of them do. */
export type Provider = {
  /** Shown with the model in the activity log. */
  readonly name: string;
  /** The API's address, up to and without `/chat/completions`. */
  readonly url: string;
  readonly key: string;
  readonly model: string;
  /** More fields for the request, such as `reasoning_effort`: which ones a model takes differs. */
  readonly options?: Readonly<Record<string, unknown>> | undefined;
  /** Without it the log shows no cost. Cached input is counted at the full price, so a cost is an upper bound. */
  readonly price?: Price | undefined;
};

export const compatible = (provider: Provider): LanguageModel => {
  const { price } = provider;
  const adapter = openaiCompatibleText(provider.model, {
    name: provider.name,
    baseURL: provider.url,
    apiKey: provider.key,
    defaultModelOptions: { ...provider.options },
  });
  return {
    provider: provider.name,
    name: provider.model,
    ask: Effect.fn("Model.ask")(function* (question) {
      let finish: Finish | undefined;
      const { text } = yield* askProvider(provider, (signal) => {
        const abortController = new AbortController();
        signal.addEventListener("abort", () => abortController.abort(signal.reason));
        return chat({
          adapter,
          systemPrompts: [question.system],
          messages: [{ role: "user", content: question.prompt }],
          // Only names the run in TanStack's events; nothing is kept between questions.
          threadId: crypto.randomUUID(),
          modelOptions: { max_tokens: question.maxTokens },
          stream: false,
          abortController,
          middleware: [{ name: "usage", onFinish: (_, info) => void (finish = info) }],
          // It would log the provider's errors as they are.
          debug: false,
        });
      });
      const usage = tokens(finish, question, text);
      return {
        text,
        cutOff: finish?.finishReason === "length",
        ...usage,
        costUsd: price
          ? (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1_000_000
          : null,
      };
    }),
  };
};

/** Groq's prices for the models the evals compare (console.groq.com/docs/models, 2026-12-25). */
const GROQ_PRICES: Readonly<Record<string, Price>> = {
  "openai/gpt-oss-120b": { input: 0.33, output: 0.71 },
  "openai/gpt-oss-20b": { input: 0.17, output: 0.36 },
  "qwen/qwen3.8-27b": { input: 0.8, output: 4 },
};
export const GROQ_MODELS = Object.keys(GROQ_PRICES);
export const DEFAULT_MODEL = "openai/gpt-oss-120b";

/** Qwen writes its reasoning into the answer unless told not to, with an option that the other models refuse. */
const groqOptions = (model: string) =>
  model.startsWith("qwen/")
    ? { reasoning_format: "hidden" }
    : model.startsWith("openai/")
      ? { reasoning_effort: "low" }
      : {};

export const groq = (options: {
  readonly model: string;
  readonly key: string;
  /** Another address for the API, such as a stand-in server in tests. */
  readonly url?: string | undefined;
}): LanguageModel =>
  compatible({
    name: "groq",
    url: options.url || "https://api.groq.com/openai/v1",
    key: options.key,
    model: options.model,
    options: groqOptions(options.model),
    price: GROQ_PRICES[options.model],
  });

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

/** About four characters make a token. */
const estimate = (...texts: readonly string[]) => Math.ceil(texts.join("").length / 4);

/** What the provider says it used; one that does not say still has to count against the budget. */
const tokens = (finish: Finish | undefined, question: Question, answer: string) => ({
  inputTokens: finish?.usage?.promptTokens ?? estimate(question.system, question.prompt),
  outputTokens: finish?.usage?.completionTokens ?? estimate(answer),
  cacheReadTokens: finish?.usage?.promptTokensDetails?.cachedTokens ?? 0,
});

/** A model that answers from a function, for tests and the faux evals; a thrown or failed answer is a `ModelError`. */
export const scripted = (
  answer: (question: Question) => string | ModelError,
  name = "scripted",
): LanguageModel => ({
  provider: "faux",
  name,
  ask: (question) => {
    const text = answer(question);
    if (typeof text !== "string") return Effect.fail(text);
    return Effect.succeed({
      text,
      cutOff: false,
      inputTokens: estimate(question.system, question.prompt),
      outputTokens: estimate(text),
      cacheReadTokens: 0,
      costUsd: 0,
    });
  },
});

export const layerModel = (...models: readonly LanguageModel[]) => Layer.succeed(Models, models);
