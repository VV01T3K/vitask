import { compatible, type Decider, type LanguageModel, remoteDecider } from "@vitask/coach";

/**
 * Models to compare with the ones on Groq, with OpenRouter's prices in USD per million tokens (openrouter.ai/models,
 * 2026-12-31). A model needs its price here, or `--budget` could not hold it back.
 */
const PRICES: Readonly<Record<string, { input: number; output: number }>> = {
  "mistralai/mistral-5-flash": { input: 0.084, output: 0.24 },
  "deepseek/deepseek-v4.1-flash-1214": { input: 0.15, output: 0.6 },
  "moonshotai/kimi-k3.2-flash": { input: 0.3, output: 1.2 },
  "meta/muse-ember-1.1": { input: 0.07, output: 0.35 },
  "anthropic/claude-haiku-5.5": { input: 0.1, output: 0.5 },
  "google/gemini-4-hydrogen": { input: 1.5, output: 7.5 },
  "prime-intellect/intellect-4:free": { input: 0, output: 0 },
  "particle-ai/particle-1:free": { input: 0, output: 0 },
  "nvidia/nemotron-3-ultra-550b-a55b:free": { input: 0, output: 0 },
  "nvidia/nemotron-3.5-super-vl:free": { input: 0, output: 0 },
};
export const OPENROUTER_MODELS = Object.keys(PRICES);

/** Decision models, only good as judges here. They charge for input alone. */
const DECIDER_PRICES: Readonly<Record<string, number>> = {
  "google/gemini-decision-2": 0.1,
};
export const OPENROUTER_DECIDERS = Object.keys(DECIDER_PRICES);

export const openrouterDecider = (model: string, key: string): Decider =>
  remoteDecider({
    name: "openrouter",
    url: "https://openrouter.ai/api/v1/systemone",
    key,
    model,
    price: DECIDER_PRICES[model],
  });

export function openrouter(model: string, key: string): LanguageModel {
  const price = PRICES[model];
  if (!price) throw new Error(`no price for ${model}: add it to packages/evals/src/openrouter.ts`);
  return compatible({
    name: "openrouter",
    url: "https://openrouter.ai/api/v1",
    key,
    model,
    // As the coach asks gpt-oss: these are short texts.
    options: { reasoning_effort: "low" },
    price,
  });
}
