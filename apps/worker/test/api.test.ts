import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { Coach, Events, layerInProcess, layerModel, scripted } from "@vitask/coach";
import { ApiError, Snapshot } from "@vitask/protocol";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { layerApi } from "../src/api.ts";

const coach = layerInProcess(Coach.layer).pipe(
  Layer.provide([
    SqliteClient.layer({ filename: ":memory:" }),
    layerModel(scripted(() => "Nice work.")),
    Layer.succeed(Events, { publish: () => Effect.void }),
  ]),
);
const { handler, dispose } = HttpRouter.toWebHandler(layerApi.pipe(Layer.provide(coach)), {
  disableLogger: true,
});
afterAll(dispose);

async function call(method: string, path: string, body?: unknown) {
  const response = await handler(
    new Request(`https://app.test${path}`, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { "Content-Type": "application/json" },
            body: typeof body === "string" ? body : JSON.stringify(body),
          }),
    }),
  );
  const text = await response.text();
  return { status: response.status, body: text === "" ? undefined : JSON.parse(text) };
}
const refusal = ({ status, body }: { status: number; body: unknown }) => ({
  status,
  ...Schema.decodeUnknownSync(ApiError)(body).error,
});

describe("the workspace API", () => {
  it("creates, changes, completes and deletes a task", async () => {
    const created = await call("POST", "/api/tasks", { title: "  Write tests  " });
    expect(created).toMatchObject({ status: 201, body: { title: "Write tests", status: "open" } });
    const path = `/api/tasks/${created.body.id}`;
    expect(await call("PATCH", path, { estimateMinutes: 25 })).toMatchObject({
      status: 200,
      body: { estimateMinutes: 25 },
    });
    expect(await call("POST", `${path}/complete`)).toMatchObject({
      status: 200,
      body: { status: "done" },
    });
    const { body } = await call("GET", "/api/snapshot");
    expect(Schema.decodeUnknownSync(Snapshot)(body).tasks).toHaveLength(1);
    expect(await call("DELETE", path)).toEqual({ status: 204, body: undefined });
    expect(refusal(await call("DELETE", path))).toMatchObject({ status: 404, code: "not_found" });
  });

  it("runs a session and lists the requests it made", async () => {
    expect(await call("POST", "/api/session/start")).toMatchObject({ body: { status: "active" } });
    expect(await call("POST", "/api/session/end")).toMatchObject({
      status: 200,
      body: { status: "ended", debrief: "Nice work." },
    });
    expect(refusal(await call("POST", "/api/session/end"))).toMatchObject({
      status: 409,
      code: "no_active_session",
    });
    const { body } = await call("GET", "/api/turns?limit=1");
    expect(body.turns).toMatchObject([{ trigger: "wrapup" }]);
  });

  it("lists no changes until an agent makes one", async () => {
    expect(await call("GET", "/api/changes?limit=5")).toEqual({
      status: 200,
      body: { changes: [] },
    });
    expect(refusal(await call("POST", "/api/changes/change_x/undo"))).toMatchObject({
      status: 404,
      code: "not_found",
    });
  });

  it("names the fields of a bad request", async () => {
    expect(refusal(await call("POST", "/api/tasks", { title: "", hack: true }))).toMatchObject({
      status: 400,
      code: "bad_request",
      issues: expect.arrayContaining([expect.objectContaining({ path: "hack" })]),
    });
    expect(refusal(await call("GET", "/api/turns?limit=0"))).toMatchObject({
      status: 400,
      issues: [{ path: "limit" }],
    });
    expect(refusal(await call("PATCH", "/api/timers/timer_hydration", {}))).toMatchObject({
      status: 400,
    });
  });

  it("answers in the same shape when there is no such endpoint, no JSON or too much of it", async () => {
    expect(refusal(await call("GET", "/api/nope"))).toMatchObject({
      status: 404,
      code: "not_found",
    });
    expect(refusal(await call("POST", "/api/tasks", "{"))).toMatchObject({ status: 400 });
    expect(refusal(await call("POST", "/api/tasks", { title: "x".repeat(70_000) }))).toMatchObject({
      status: 400,
    });
  });
});
