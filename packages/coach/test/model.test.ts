import { afterEach, describe, expect, it } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import * as Effect from "effect/Effect";

import { groq, type GroqModel } from "../src/index.ts";

let stop = () => {};
afterEach(() => stop());

/** A stand-in for Groq on localhost; records the requests and answers each with `status` and `lines`. */
async function groqServer(status: number, body: string, name: GroqModel = "openai/gpt-oss-120b") {
  const requests: { authorization: string | undefined; body: Record<string, unknown> }[] = [];
  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    let text = "";
    for await (const chunk of request) text += String(chunk);
    requests.push({ authorization: request.headers.authorization, body: JSON.parse(text) });
    const type = status === 200 ? "text/event-stream" : "application/json";
    response.writeHead(status, { "content-type": type }).end(body);
  };
  const server = createServer((request, response) => void answer(request, response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stop = () => void server.close();
  const { port } = server.address() as AddressInfo;
  const model = groq({
    model: name,
    apiKey: "secret-key",
    baseUrl: `http://127.0.0.1:${port}/openai/v1`,
  });
  return { requests, ask: model.ask({ system: "Be kind.", prompt: "Hello?", maxTokens: 50 }) };
}

const chunk = (choice: object, extra: object = {}) =>
  `data: ${JSON.stringify({
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "openai/gpt-oss-120b",
    choices: [{ index: 0, delta: {}, finish_reason: null, ...choice }],
    ...extra,
  })}\n\n`;

describe("groq", () => {
  it("asks with the system prompt, low reasoning and the token limit, and counts what it used", async () => {
    const usage = {
      prompt_tokens: 1_000,
      completion_tokens: 200,
      total_tokens: 1_200,
      prompt_tokens_details: { cached_tokens: 400 },
    };
    const { requests, ask } = await groqServer(
      200,
      chunk({ delta: { role: "assistant", content: "Hi " } }) +
        chunk({ delta: { content: "there." } }) +
        chunk({ finish_reason: "length" }, { x_groq: { id: "r", usage } }) +
        "data: [DONE]\n\n",
    );
    const answer = await Effect.runPromise(ask);
    expect(answer).toMatchObject({
      text: "Hi there.",
      cutOff: true,
      inputTokens: 1_000,
      outputTokens: 200,
      cacheReadTokens: 400,
    });
    expect(answer.costUsd).toBeCloseTo((1_000 * 0.33 + 200 * 0.71) / 1_000_000, 10);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      authorization: "Bearer secret-key",
      body: {
        model: "openai/gpt-oss-120b",
        max_completion_tokens: 50,
        reasoning_effort: "low",
        messages: [
          { role: "system", content: "Be kind." },
          { role: "user", content: "Hello?" },
        ],
      },
    });
  });

  it("keeps Qwen's reasoning out of the answer, with the option only Qwen takes", async () => {
    const body = `${chunk({ delta: { content: "Hi." }, finish_reason: "stop" })}data: [DONE]\n\n`;
    const qwen = await groqServer(200, body, "qwen/qwen3.8-27b");
    await Effect.runPromise(qwen.ask);
    expect(qwen.requests[0]?.body).toMatchObject({ reasoning_format: "hidden" });
    stop();
    const gptOss = await groqServer(200, body);
    await Effect.runPromise(gptOss.ask);
    expect(gptOss.requests[0]?.body).not.toHaveProperty("reasoning_format");
  });

  it("reports a refusal without the deployer's account", async () => {
    const { ask } = await groqServer(
      400,
      JSON.stringify({ error: { message: "Refused in organization `org_01abcDEF` on tokens" } }),
    );
    const error = await Effect.runPromise(Effect.flip(ask));
    expect(error.message).toContain("organization `org_[redacted]`");
  });
});
