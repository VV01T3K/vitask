import { ApiError } from "@vitask/protocol";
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

export type HttpResult<T> = { data: T; serverDate: number | null };

/** JSON over HTTP to the Worker; answers are validated, errors become `RequestFailed` with a `UiError`. */
export async function http<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  schema: Schema.ConstraintDecoder<T>,
  body?: unknown,
): Promise<HttpResult<T>> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new RequestFailed({ code: "network", message: "Could not reach the server." });
  }
  const dateHeader = response.headers.get("Date");
  const serverDate = dateHeader ? Date.parse(dateHeader) : null;
  const text = await response.text();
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
  return { data: answer.success, serverDate: Number.isNaN(serverDate) ? null : serverDate };
}
