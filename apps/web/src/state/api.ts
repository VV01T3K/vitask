import { ApiError, WORKSPACE_HEADER } from "@vitask/protocol";
import * as Schema from "effect/Schema";

import type { UiError } from "./types.ts";

export class RequestFailed extends Error {
  constructor(readonly error: UiError) {
    super(error.message);
  }
}

export function toUiError(error: unknown): UiError {
  if (error instanceof RequestFailed) return error.error;
  if (error && typeof error === "object" && "code" in error && "message" in error)
    return error as UiError;
  return { code: "network", message: "Could not reach the server." };
}

const decodeApiError = Schema.decodeUnknownResult(ApiError);

/** Without an answer for this long a request has failed, so that it does not hold up the ones waiting for it. */
const ANSWER_WITHIN_MS = 15_000;

export type Workspace = {
  /** The one the page shows, once that is known. */
  readonly id: () => string | null;
  /** The browser's cookies no longer lead to it. */
  readonly onLost: () => void;
};

/** `request` for one page: every request says which workspace it is meant for. */
export const createHttp =
  ({ id, onLost }: Workspace): typeof request =>
  async (method, path, schema, body, options) => {
    const workspaceId = id();
    const headers: Record<string, string> =
      workspaceId === null ? {} : { [WORKSPACE_HEADER]: workspaceId };
    try {
      return await request(method, path, schema, body, { ...options, headers });
    } catch (error) {
      if (workspaceId !== null && toUiError(error).code === "unauthorized") onLost();
      throw error;
    }
  };

/** JSON over HTTP to the Worker; answers are validated, errors become `RequestFailed` with a `UiError`. */
export async function request<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  schema: Schema.ConstraintDecoder<T>,
  body?: unknown,
  options: { withinMs?: number; headers?: Record<string, string> } = {},
): Promise<T> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: {
        ...options.headers,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      signal: AbortSignal.timeout(options.withinMs ?? ANSWER_WITHIN_MS),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    text = await response.text();
  } catch {
    throw new RequestFailed({ code: "network", message: "Could not reach the server." });
  }
  let json: unknown;
  try {
    if (text !== "") json = JSON.parse(text);
  } catch {
    // Not JSON: it stays undefined, and decoding it below fails.
  }
  if (!response.ok) {
    const failure = decodeApiError(json);
    throw new RequestFailed(
      failure._tag === "Success"
        ? failure.success.error
        : { code: "internal", message: `The server answered ${response.status}.` },
    );
  }
  const answer = Schema.decodeUnknownResult(schema)(json);
  if (answer._tag === "Failure")
    throw new RequestFailed({
      code: "invalid_response",
      message: "The server sent something this page does not understand. Reload to update.",
    });
  return answer.success;
}
