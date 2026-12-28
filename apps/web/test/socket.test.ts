import { beforeEach, describe, expect, it } from "bun:test";

import { backoffMs, LiveSocket } from "../src/state/socket.ts";
import type { Action } from "../src/state/types.ts";
import { snapshot } from "./fixtures.ts";

class FakeSocket {
  readyState = 0;
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

/** Manual clock: timers run only when the test advances time. */
class Clock {
  now = 0;
  timers = new Map<number, { at: number; fn: () => void }>();
  next = 1;
  setTimeout = (fn: () => void, ms: number) => {
    const id = this.next++;
    this.timers.set(id, { at: this.now + ms, fn });
    return id;
  };
  clearTimeout = (id: unknown) => void this.timers.delete(id as number);
  advance(ms: number) {
    const until = this.now + ms;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, t]) => t.at <= until)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].fn();
    }
    this.now = until;
  }
}

let sockets: FakeSocket[];
let actions: Action[];
let clock: Clock;
let online: boolean;
let live: LiveSocket;
let told: string[];

beforeEach(() => {
  sockets = [];
  actions = [];
  clock = new Clock();
  online = true;
  told = [];
  live = new LiveSocket("ws://test/api/ws?protocol=3", (action) => actions.push(action), {
    createSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    now: () => clock.now,
    random: () => 1,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    isOnline: () => online,
    onRefused: () => void told.push("refused"),
    onOtherWorkspace: () => void told.push("other workspace"),
  });
});

const statuses = () =>
  actions.flatMap((a) => (a.type === "connection" ? [a.connection.status] : []));
const hello = { type: "hello", protocol: 3, workspaceId: "w1", snapshot: snapshot() };

describe("LiveSocket", () => {
  it("backs off exponentially with jitter, capped at 30 s", () => {
    expect(backoffMs(1, 1)).toBe(500);
    expect(backoffMs(3, 1)).toBe(2_000);
    expect(backoffMs(3, 0)).toBe(1_000);
    expect(backoffMs(20, 1)).toBe(30_000);
  });

  it("connects, forwards validated messages and drops invalid ones with a resync", () => {
    live.start();
    sockets[0]!.open();
    sockets[0]!.receive(hello);
    sockets[0]!.receive({ type: "task.upserted", task: { id: "broken" } });
    expect(statuses()).toEqual(["connecting", "open"]);
    expect(actions.filter((a) => a.type !== "connection")).toEqual([
      { type: "snapshot", snapshot: snapshot(), receivedAt: 0 },
    ]);
    expect(sockets[0]!.sent).toEqual([{ type: "resync" }]);
  });

  it("reconnects with backoff", () => {
    live.start();
    sockets[0]!.open();
    sockets[0]!.close();
    expect(actions.at(-1)).toEqual({
      type: "connection",
      connection: { status: "reconnecting", attempt: 1, retryAt: 500 },
    });
    clock.advance(499);
    expect(sockets).toHaveLength(1);
    clock.advance(1);
    expect(sockets).toHaveLength(2);
    sockets[1]!.close(); // failed attempt: longer wait
    expect(actions.at(-1)).toMatchObject({ connection: { attempt: 2, retryAt: 1_500 } });
    clock.advance(1_000);
    sockets[2]!.open();
    expect(sockets[2]!.sent).toEqual([]); // the server sends a snapshot by itself
    expect(statuses().at(-1)).toBe("open");
  });

  it("waits for the network when offline and retries at once when it is back", () => {
    live.start();
    sockets[0]!.open();
    online = false;
    sockets[0]!.close();
    expect(statuses().at(-1)).toBe("offline");
    clock.advance(60_000);
    expect(sockets).toHaveLength(1);
    online = true;
    live.checkNow();
    expect(sockets).toHaveLength(2);
  });

  it("closes a silent connection after an unanswered ping", () => {
    live.start();
    sockets[0]!.open();
    clock.advance(25_000);
    expect(sockets[0]!.sent).toEqual([{ type: "ping" }]);
    clock.advance(10_000);
    expect(sockets[0]!.readyState).toBe(3);
    expect(statuses().at(-1)).toBe("reconnecting");
  });

  it("does not wait for the browser to give up on a dead connection", () => {
    live.start();
    const [dead] = sockets;
    dead!.open();
    dead!.close = () => {}; // the close event comes much later
    clock.advance(35_000);
    expect(statuses().at(-1)).toBe("reconnecting");
    clock.advance(500);
    sockets[1]!.open();
    dead!.onclose?.();
    expect(statuses().at(-1)).toBe("open");
    expect(sockets).toHaveLength(2);
  });

  it("checks soon after the tab is back whether the connection is alive", () => {
    live.start();
    sockets[0]!.open();
    live.checkNow();
    expect(sockets[0]!.sent).toEqual([{ type: "ping" }]);
    sockets[0]!.receive({ type: "pong" });
    clock.advance(3_000);
    expect(statuses().at(-1)).toBe("open");
    live.checkNow();
    clock.advance(3_000);
    expect(statuses().at(-1)).toBe("reconnecting");
  });

  it("notices when it is not let in, and when it gets another workspace", () => {
    live.start();
    sockets[0]!.open();
    sockets[0]!.receive(hello);
    expect(live.workspaceId).toBe("w1");
    sockets[0]!.close();
    expect(told).toEqual([]);
    clock.advance(500);
    sockets[1]!.close();
    expect(told).toEqual(["refused"]);
    clock.advance(1_000);
    sockets[2]!.open();
    sockets[2]!.receive({ ...hello, workspaceId: "w2" });
    expect(told).toEqual(["refused", "other workspace"]);
    expect(live.workspaceId).toBe("w1");
    expect(actions.filter((a) => a.type === "snapshot")).toHaveLength(1);
  });

  it("stop closes for good", () => {
    live.start();
    sockets[0]!.open();
    live.stop();
    clock.advance(60_000);
    expect(sockets).toHaveLength(1);
  });
});
