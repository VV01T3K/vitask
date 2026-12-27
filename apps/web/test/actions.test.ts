import { describe, expect, it } from "bun:test";

import { createActions } from "../src/state/actions.ts";
import { type http, RequestFailed } from "../src/state/api.ts";
import { createStore } from "../src/state/store.ts";
import type { UiError } from "../src/state/types.ts";
import { viewTasks } from "../src/state/view.ts";
import { change, snapshot, task } from "./fixtures.ts";

function setup(respond: (method: string, path: string, body: unknown) => unknown) {
  const store = createStore();
  store.dispatch({ type: "snapshot", snapshot: snapshot() });
  const notified: UiError[] = [];
  const bodies: unknown[] = [];
  const fakeHttp = (async (method: string, path: string, _schema: unknown, body?: unknown) => {
    bodies.push(body);
    const data = await respond(method, path, body);
    if (data instanceof RequestFailed) throw data;
    return { data, serverDate: null };
  }) as unknown as typeof http;
  let id = 0;
  const actions = createActions({
    store,
    http: fakeHttp,
    now: () => 5_000,
    newId: () => `id-${++id}-padding`,
    notify: (error) => notified.push(error),
  });
  return { store, actions, notified, bodies };
}

describe("actions", () => {
  it("shows a new task before the server answers, then keeps the server's copy", async () => {
    const { store, actions } = setup(() => task({ id: "t2", title: "Draft" }));
    const pending = actions.addTask({ title: "  Draft " });
    expect(viewTasks(store.getState()).at(-1)).toMatchObject({ title: "Draft", status: "open" });
    expect(await pending).toBeNull();
    expect(viewTasks(store.getState()).map((t) => t.id)).toEqual(["t1", "t2"]);
  });

  it("shows a new task once when its live update arrives before the HTTP answer", async () => {
    let answer: (value: unknown) => void = () => {};
    const { store, actions, bodies } = setup(() => new Promise((resolve) => (answer = resolve)));
    const pending = actions.addTask({ title: "Draft" });
    const id = (bodies[0] as { id: string }).id;
    expect(id).toMatch(/^task_/);
    const created = task({ id, title: "Draft" });
    store.dispatch({ type: "message", message: { type: "task.upserted", task: created } });
    expect(viewTasks(store.getState()).filter((t) => t.title === "Draft")).toHaveLength(1);
    answer(created);
    expect(await pending).toBeNull();
    expect(viewTasks(store.getState()).map((t) => t.id)).toEqual(["t1", id]);
  });

  it("completes a task that is still being saved, once the server has it", async () => {
    const calls: string[] = [];
    let answer: (value: unknown) => void = () => {};
    const { store, actions, notified } = setup((method, path) => {
      calls.push(`${method} ${path}`);
      if (path === "/api/tasks") return new Promise((resolve) => (answer = resolve));
      return task({ id: path.split("/")[3]!, title: "Draft", status: "done", updatedAt: 9_000 });
    });
    const adding = actions.addTask({ title: "Draft" });
    const { id } = viewTasks(store.getState()).at(-1)!;
    const completing = actions.completeTask(id);
    expect(viewTasks(store.getState()).at(-1)).toMatchObject({ id, status: "done" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual(["POST /api/tasks"]);
    answer(task({ id, title: "Draft" }));
    await Promise.all([adding, completing]);
    expect(calls).toEqual(["POST /api/tasks", `POST /api/tasks/${id}/complete`]);
    expect(viewTasks(store.getState()).at(-1)).toMatchObject({ id, status: "done" });
    expect(notified).toEqual([]);
  });

  it("validates with the protocol schema before sending", async () => {
    const { actions, store } = setup(() => {
      throw new Error("must not be called");
    });
    const error = await actions.addTask({ title: "   " });
    expect(error?.code).toBe("bad_request");
    expect(store.getState().ops).toEqual([]);
  });

  it("rolls a failed completion back and reports it", async () => {
    const { store, actions, notified } = setup(
      () => new RequestFailed({ code: "not_found", message: "No task with id t1." }),
    );
    await actions.completeTask("t1");
    expect(viewTasks(store.getState())[0]?.status).toBe("open");
    expect(store.getState().ops).toEqual([]);
    expect(notified).toEqual([{ code: "not_found", message: "No task with id t1." }]);
  });

  it("rolls back a failed delete", async () => {
    const { store, actions } = setup(
      () => new RequestFailed({ code: "network", message: "offline" }),
    );
    await actions.deleteTask("t1");
    expect(viewTasks(store.getState()).map((t) => t.id)).toEqual(["t1"]);
  });

  it("keeps an undone change, and reports a refused undo", async () => {
    const undone = change({ undoable: false, undoneAt: 6_000 });
    const { store, actions, notified } = setup((_method, path) =>
      path === "/api/changes/c1/undo"
        ? undone
        : new RequestFailed({ code: "conflict", message: "It was changed again since." }),
    );
    store.dispatch({ type: "changes.loaded", changes: [change(), change({ id: "c2", at: 1 })] });
    await actions.undoChange("c1");
    await actions.undoChange("c2");
    expect(store.getState().changes).toEqual([undone, change({ id: "c2", at: 1 })]);
    expect(notified).toMatchObject([{ code: "conflict" }]);
  });
});
