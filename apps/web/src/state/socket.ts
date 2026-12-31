import { type ClientMessage, ServerMessage } from "@vitask/protocol";
import * as Schema from "effect/Schema";

import type { Action } from "./types.ts";

/** The parts of the browser the socket needs; tests pass fakes. */
export type SocketEnv = {
  createSocket: (url: string) => WebSocket;
  now: () => number;
  random: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  isOnline: () => boolean;
  /** The server did not let the socket in, or could not be reached. */
  onRefused: () => void;
  /** The server greeted the page with another workspace than before. */
  onOtherWorkspace: () => void;
};

const decodeMessage = Schema.decodeUnknownResult(Schema.fromJsonString(ServerMessage));

const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 30_000;
const PING_EVERY_MS = 25_000;
const PONG_WITHIN_MS = 10_000;
/** While the user waits for it. */
const PONG_SOON_MS = 3_000;

/** Delay before reconnect attempt `attempt` (1-based): exponential, capped, with jitter in [50%, 100%]. */
export function backoffMs(attempt: number, random: number): number {
  const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (attempt - 1));
  return Math.round(ceiling * (0.5 + random / 2));
}

/**
 * One WebSocket to the workspace, kept open: reconnects with backoff and validates every message against the protocol.
 * Events are not replayed; instead, the server greets every connection with a fresh snapshot.
 */
export class LiveSocket {
  #socket: WebSocket | null = null;
  #attempt = 0;
  #everOpened = false;
  #stopped = false;
  #retryTimer: unknown = null;
  #pingTimer: unknown = null;
  #pongTimer: unknown = null;
  #workspaceId: string | null = null;

  constructor(
    private readonly url: string,
    private readonly dispatch: (action: Action) => void,
    private readonly env: SocketEnv,
  ) {}

  /** The workspace that the page shows, once the server has said. */
  get workspaceId(): string | null {
    return this.#workspaceId;
  }

  start(): void {
    this.#stopped = false;
    this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    this.#clearTimers();
    this.#socket?.close(1000);
    this.#socket = null;
  }

  /**
   * The browser came back online, or the tab became visible: retry now instead of waiting out the backoff, and make sure
   * that a connection from before is still alive.
   */
  checkNow(): void {
    if (this.#stopped) return;
    if (this.#socket) {
      if (this.#socket.readyState === 1) this.#ping(PONG_SOON_MS);
      return;
    }
    this.env.clearTimeout(this.#retryTimer);
    this.#connect();
  }

  #connect(): void {
    this.#retryTimer = null;
    if (!this.env.isOnline()) {
      this.dispatch({ type: "connection", connection: { status: "offline" } });
      return; // `checkNow` runs on the browser's `online` event
    }
    if (!this.#everOpened)
      this.dispatch({ type: "connection", connection: { status: "connecting" } });
    const socket = this.env.createSocket(this.url);
    this.#socket = socket;
    let opened = false;
    socket.onopen = () => {
      if (this.#socket !== socket) return;
      opened = true;
      this.#everOpened = true;
      this.#attempt = 0;
      this.dispatch({ type: "connection", connection: { status: "open" } });
      this.#schedulePing();
    };
    socket.onmessage = (event) => {
      if (this.#socket !== socket) return;
      this.#onMessage(String(event.data));
    };
    socket.onclose = () => {
      if (this.#socket !== socket) return;
      if (!opened) this.env.onRefused();
      this.#reconnect();
    };
    socket.onerror = () => {}; // a close event follows
  }

  #onMessage(raw: string): void {
    const message = decodeMessage(raw);
    if (message._tag === "Failure") {
      // Our copy may now differ from the server's: start over from a snapshot.
      console.warn("vitask: dropped an invalid server message", message.failure.message);
      this.#send({ type: "resync" });
      return;
    }
    this.#schedulePing(); // any message proves the line is alive
    if (message.success.type === "hello") {
      const { snapshot, workspaceId } = message.success;
      if (this.#workspaceId !== null && this.#workspaceId !== workspaceId)
        return this.env.onOtherWorkspace();
      this.#workspaceId = workspaceId;
      return this.dispatch({ type: "snapshot", snapshot, receivedAt: this.env.now() });
    }
    this.dispatch({ type: "message", message: message.success });
  }

  #send(message: ClientMessage): void {
    if (this.#socket?.readyState === 1) this.#socket.send(JSON.stringify(message));
  }

  #schedulePing(): void {
    this.env.clearTimeout(this.#pingTimer);
    this.env.clearTimeout(this.#pongTimer);
    this.#pingTimer = this.env.setTimeout(() => this.#ping(PONG_WITHIN_MS), PING_EVERY_MS);
  }

  #ping(answerWithinMs: number): void {
    this.env.clearTimeout(this.#pingTimer);
    this.env.clearTimeout(this.#pongTimer);
    this.#send({ type: "ping" });
    // No answer: the connection is dead. The browser may take a minute more to say so, so this does not wait for it.
    this.#pongTimer = this.env.setTimeout(() => {
      this.#socket?.close(4000);
      if (this.#socket) this.#reconnect();
    }, answerWithinMs);
  }

  #reconnect(): void {
    this.#socket = null;
    this.#clearTimers();
    if (!this.#stopped) this.#scheduleReconnect();
  }

  #scheduleReconnect(): void {
    this.#attempt += 1;
    if (!this.env.isOnline()) {
      this.dispatch({ type: "connection", connection: { status: "offline" } });
      return;
    }
    const delay = backoffMs(this.#attempt, this.env.random());
    this.dispatch({
      type: "connection",
      connection: {
        status: "reconnecting",
        attempt: this.#attempt,
        retryAt: this.env.now() + delay,
      },
    });
    this.#retryTimer = this.env.setTimeout(() => this.#connect(), delay);
  }

  #clearTimers(): void {
    this.env.clearTimeout(this.#retryTimer);
    this.env.clearTimeout(this.#pingTimer);
    this.env.clearTimeout(this.#pongTimer);
    this.#retryTimer = this.#pingTimer = this.#pongTimer = null;
  }
}
