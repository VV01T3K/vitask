import { describe, expect, it } from "bun:test";

import { createActions } from "../src/state/actions.ts";
import { type request, RequestFailed } from "../src/state/api.ts";
import { createStore } from "../src/state/store.ts";
import type { UiError } from "../src/state/types.ts";
import { viewTasks } from "../src/state/view.ts";
import { change, session, snapshot, task } from "./fixtures.ts";

function setup(respond: (method: string, path: string, body: unknown) => unknown) {
  const store = createStore();
  store.dispatch({ type: "snapshot", snapshot: snapshot({ now: 5_000 }), receivedAt: 5_000 });
  const notified: UiError[] = [];
  const bodies: unknown[] = [];
  const fakeHttp = (async (method: string, path: string, _schema: unknown, body?: unknown) => {
    bodies.push(body);
    const data = await respond(method, path, body);
    if (data instanceof RequestFailed) throw data;
    return data;
  }) as unknown as typeof request;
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

  it("adds a step only once its task is saved", async () => {
    const calls: { body: unknown; answer: (value: unknown) => void }[] = [];
    const { store, actions } = setup(
      (_method, _path, body) => new Promise((answer) => calls.push({ body, answer })),
    );
    const parent = actions.addTask({ title: "Trip" });
    const { id } = viewTasks(store.getState()).at(-1)!;
    const step = actions.addTask({ title: "Book", parentId: id });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toHaveLength(1);
    calls[0]!.answer(task({ id, title: "Trip" }));
    await parent;
    expect(calls[1]!.body).toMatchObject({ title: "Book", parentId: id });
    calls[1]!.answer(task({ id: "s1", title: "Book", parentId: id }));
    expect(await step).toBeNull();
  });

  it("wraps up even when an earlier request gets no answer", async () => {
    const paths: string[] = [];
    const { actions } = setup((_method, path) => {
      paths.push(path);
      return path.endsWith("/complete") ? new Promise(() => {}) : session();
    });
    void actions.completeTask("t1");
    expect(await actions.endSession()).toBeNull();
    expect(paths).toEqual(["/api/tasks/t1/complete", "/api/session/end"]);
  }, 10_000);

  it("sends the writes to one task in the order they were made", async () => {
    const calls: { path: string; answer: (value: unknown) => void }[] = [];
    const { store, actions } = setup(
      (_method, path) => new Promise((answer) => calls.push({ path, answer })),
    );
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const all = [actions.completeTask("t1"), actions.reopenTask("t1"), actions.deleteTask("t1")];
    const ending = actions.endSession();
    expect(calls.map((call) => call.path)).toEqual(["/api/tasks/t1/complete"]);
    calls[0]!.answer(task({ status: "done", updatedAt: 6_000 }));
    await settle();
    expect(calls.slice(1).map((call) => call.path)).toEqual(["/api/tasks/t1"]);
    calls[1]!.answer(new RequestFailed({ code: "network", message: "offline" }));
    await settle();
    expect(calls).toHaveLength(3); // a write that fails does not hold up the next
    calls[2]!.answer(undefined);
    await Promise.all(all);
    await settle();
    expect(viewTasks(store.getState())).toEqual([]);
    // The debrief is written from what the server has, so the end of the session goes last.
    expect(calls.at(-1)?.path).toBe("/api/session/end");
    calls[3]!.answer(session({ status: "ended", debrief: "Nice." }));
    expect(await ending).toBeNull();
    expect(store.getState().server?.session?.debrief).toBe("Nice.");
  });

  it("sends nothing about a task that could not be created", async () => {
    const refused = { code: "limit_reached", message: "Full." } as const;
    const { store, actions, bodies, notified } = setup(() => new RequestFailed(refused));
    const adding = actions.addTask({ title: "Draft" });
    const { id } = viewTasks(store.getState()).at(-1)!;
    const later = [actions.completeTask(id), actions.deleteTask(id)];
    expect(await adding).toEqual(refused);
    await Promise.all(later);
    expect(bodies).toHaveLength(1);
    expect(notified).toEqual([refused, refused]);
  });

  it("dates what it shows by the server's clock", async () => {
    const { store, actions } = setup(() => new Promise(() => {}));
    store.dispatch({ type: "snapshot", snapshot: snapshot({ now: 65_000 }), receivedAt: 5_000 });
    void actions.completeTask("t1");
    expect(viewTasks(store.getState())[0]?.completedAt).toBe(65_000);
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
    const { store, actions } = setup((_method, path) =>
      path === "/api/changes/c1/undo"
        ? undone
        : new RequestFailed({ code: "conflict", message: "It was changed again since." }),
    );
    store.dispatch({ type: "changes.loaded", changes: [change(), change({ id: "c2", at: 1 })] });
    expect(await actions.undoChange("c1")).toBeNull();
    expect(await actions.undoChange("c2")).toMatchObject({ code: "conflict" });
    expect(store.getState().changes).toEqual([undone, change({ id: "c2", at: 1 })]);
  });
});
