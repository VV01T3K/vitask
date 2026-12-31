// The check that a workspace's visitor is human, by Cloudflare Turnstile. It is off until the deployment has keys for it.
import { type HumanCheck, HumanProof } from "@vitask/protocol";
import * as Schema from "effect/Schema";

import { apiError } from "./http.ts";

export type TurnstileKeys = { readonly siteKey: string; readonly secretKey: string };

const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const VERIFY_WITHIN_MS = 10_000;
const PASSED = "human";
const MAX_BODY_LENGTH = 4096;

const decodeProof = Schema.decodeUnknownOption(Schema.fromJsonString(HumanProof));
const decodeVerdict = Schema.decodeUnknownPromise(Schema.Struct({ success: Schema.Boolean }));

/** One workspace's check. Passing it once is enough: its limits hold for people, too. */
export class Human {
  constructor(
    private readonly kv: Pick<SyncKvStorage, "get" | "put">,
    private readonly keys: TurnstileKeys | null,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  get passed(): boolean {
    return this.keys === null || this.kv.get(PASSED) === true;
  }

  /** `GET`: what the page has to do. `POST`: what Turnstile gave the page. */
  async answer(request: Request): Promise<Response> {
    if (request.method === "GET")
      return Response.json({
        siteKey: this.passed ? null : (this.keys?.siteKey ?? null),
      } satisfies HumanCheck);
    if (request.method !== "POST") return apiError("not_found", "No such endpoint");
    if (this.keys && !this.passed) {
      const body = await request.text();
      const proof = body.length > MAX_BODY_LENGTH ? undefined : decodeProof(body);
      if (proof?._tag !== "Some") return apiError("bad_request", "Expected { token }");
      if (!(await this.#verify(proof.value.token, this.keys.secretKey)))
        return apiError("bad_request", "The check that you are human did not pass.");
      this.kv.put(PASSED, true);
    }
    return new Response(null, { status: 204 });
  }

  async #verify(token: string, secret: string): Promise<boolean> {
    // Not as a method: the platform's `fetch` refuses another `this`.
    const { fetcher } = this;
    const response = await fetcher(VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret, response: token }),
      signal: AbortSignal.timeout(VERIFY_WITHIN_MS),
    });
    return (await decodeVerdict(await response.json())).success;
  }
}
