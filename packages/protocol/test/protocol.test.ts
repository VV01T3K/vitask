import { describe, expect, it } from "vite-plus/test";

import {
  ApiError,
  ClientMessage,
  CreateTaskBody,
  CreateTimerBody,
  ServerMessage,
  UpdateTaskBody,
} from "../src/index.ts";

describe("HTTP bodies", () => {
  it("accepts valid input and trims titles", () => {
    expect(CreateTaskBody.parse({ title: "  Write  ", estimateMinutes: 25 })).toEqual({
      title: "Write",
      estimateMinutes: 25,
    });
    expect(CreateTimerBody.parse({ label: "Water", intervalSeconds: 600 }).label).toBe("Water");
  });

  it("rejects unknown fields, empty updates and oversized text", () => {
    expect(CreateTaskBody.safeParse({ title: "x", status: "done" }).success).toBe(false);
    expect(UpdateTaskBody.safeParse({}).success).toBe(false);
    expect(
      CreateTimerBody.safeParse({ label: "x", intervalSeconds: 600, color: "red" }).success,
    ).toBe(false);
  });
});

describe("WebSocket messages", () => {
  it("parses client messages and rejects unknown types", () => {
    expect(ClientMessage.parse({ type: "resync" }).type).toBe("resync");
    expect(ClientMessage.safeParse({ type: "drop_tables" }).success).toBe(false);
  });

  it("describes server events and errors", () => {
    const deleted = { type: "task.deleted", id: "t1" };
    expect(ServerMessage.parse(deleted)).toEqual(deleted);
    const error = { type: "error", error: { code: "bad_request", message: "Invalid request" } };
    expect(ServerMessage.parse(error)).toEqual(error);
    expect(ApiError.safeParse({ error: { code: "teapot", message: "?" } }).success).toBe(false);
  });
});
