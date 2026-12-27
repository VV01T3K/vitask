import { describe, expect, it } from "bun:test";

import * as Schema from "effect/Schema";

import {
  ApiError,
  ClientMessage,
  CreateTaskBody,
  CreateTimerBody,
  invalidInput,
  ServerMessage,
  STRICT,
  UpdateTaskBody,
} from "../src/index.ts";

const decode = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, input: unknown) =>
  Schema.decodeUnknownSync(schema, STRICT)(input);
const refuses = (schema: Schema.ConstraintDecoder<unknown>, input: unknown) =>
  Schema.decodeUnknownResult(schema, STRICT)(input)._tag === "Failure";

describe("HTTP bodies", () => {
  it("accepts valid input and trims titles", () => {
    expect(decode(CreateTaskBody, { title: "  Write  ", estimateMinutes: 25 })).toEqual({
      title: "Write",
      estimateMinutes: 25,
    });
    expect(decode(CreateTimerBody, { label: "Water", intervalSeconds: 600 }).label).toBe("Water");
  });

  it("rejects unknown fields, blank titles, empty updates and oversized text", () => {
    expect(refuses(CreateTaskBody, { title: "x", status: "done" })).toBe(true);
    expect(refuses(CreateTaskBody, { title: "   " })).toBe(true);
    expect(refuses(CreateTaskBody, { title: "x".repeat(201) })).toBe(true);
    expect(refuses(UpdateTaskBody, {})).toBe(true);
    expect(refuses(CreateTimerBody, { label: "x", intervalSeconds: 600, color: "red" })).toBe(true);
    expect(refuses(CreateTimerBody, { label: "x", intervalSeconds: 1.5 })).toBe(true);
  });

  it("names the field that is wrong", () => {
    const result = Schema.decodeUnknownResult(CreateTimerBody)({ label: "", intervalSeconds: 9 });
    if (result._tag !== "Failure") throw new Error("expected a failure");
    expect(invalidInput(result.failure)).toMatchObject({
      code: "bad_request",
      issues: [{ path: "label" }],
    });
  });
});

describe("WebSocket messages", () => {
  it("parses client messages and rejects unknown types", () => {
    expect(decode(ClientMessage, { type: "resync" }).type).toBe("resync");
    expect(refuses(ClientMessage, { type: "drop_tables" })).toBe(true);
  });

  it("describes server events and errors", () => {
    const deleted = { type: "task.deleted", id: "t1" } as const;
    expect(decode(ServerMessage, deleted)).toEqual(deleted);
    const error = {
      type: "error",
      error: { code: "bad_request", message: "Invalid request" },
    } as const;
    expect(decode(ServerMessage, error)).toEqual(error);
    expect(refuses(ApiError, { error: { code: "teapot", message: "?" } })).toBe(true);
  });
});
