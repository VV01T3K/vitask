import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  getCurrentSystemPrompt,
  type AssistantMessage,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { ServerEvent } from "@vitask/protocol";

import type { CoachConfig } from "../src/config.ts";
import { InMemoryWorkspaceStore } from "../src/memory-store.ts";
import { CoachRuntime } from "../src/runtime.ts";

/**
 * A runtime on memory storage and a faux model. Each prompt (hype, nudge, wrap-up) gets a canned answer chosen by its
 * system prompt, unless the test queued one in `scripted`; `prompts` records what the model was asked.
 */
export async function createTestCoach(config: Partial<CoachConfig> = {}) {
  const faux = fauxProvider({ provider: "faux", models: [{ id: "coach", reasoning: false }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const scripted: AssistantMessage[] = [];
  const prompts: string[] = [];
  const dispatch: FauxResponseFactory = (context) => {
    const system = getCurrentSystemPrompt(context.messages);
    prompts.push(JSON.stringify(context.messages.filter((message) => message.role === "user")));
    const next = scripted.shift();
    if (next) return next;
    if (system.includes("micro celebration")) return fauxAssistantMessage("Hype: nailed it.");
    if (system.includes("wellbeing and healthy habits"))
      return fauxAssistantMessage("Nudge: sip some water.");
    if (system.includes("summarizing a user's focus session"))
      return fauxAssistantMessage("Debrief: a calm, solid session.");
    throw new Error(`unexpected prompt: ${system.slice(0, 80)}`);
  };
  faux.setResponses(Array.from({ length: 500 }, () => dispatch));

  const events: ServerEvent[] = [];
  const store = new InMemoryWorkspaceStore();
  const runtime = await CoachRuntime.open({
    storage: new MemoryStorage(),
    store,
    models,
    publish: (event) => events.push(event),
    config: {
      provider: "faux",
      model: "coach",
      minTimerIntervalSeconds: 0,
      ...config,
    },
  });
  runtime.resume();
  return { runtime, store, events, scripted, prompts };
}

export async function waitFor<T>(
  probe: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
