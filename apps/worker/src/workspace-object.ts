import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import { Agent, Alarm, Coach, Events, layerModel, Settings, SharedBudget } from "@vitask/coach";
import {
  ClientMessage,
  invalidInput,
  PROTOCOL_VERSION,
  type ServerMessage,
  STRICT,
} from "@vitask/protocol";
import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";

import { layerApi } from "./api.ts";
import { coaching, type Env } from "./env.ts";
import { apiError } from "./http.ts";
import { admission, closeSocket, openSockets, socketTag } from "./sockets.ts";
import { type ToolName, TOOLS } from "./tools.ts";

const decodeMessage = Schema.decodeUnknownResult(Schema.fromJsonString(ClientMessage), STRICT);
const text = (message: ServerMessage) => JSON.stringify(message);

/** Far more than a person with a few tabs and agents needs. */
const REQUESTS_PER_MINUTE = 300;
const MAX_SOCKETS = 30;
const TOO_MANY = "Too many requests. Wait a minute and try again.";

/**
 * One user's agent: a `Coach` on this object's own SQLite database, with the object's alarm as its clock and the open
 * WebSockets as its audience. Everything durable is in the database, so the object can be evicted at any moment.
 */
export class WorkspaceObject extends DurableObject<Env> {
  readonly #runtime: ManagedRuntime.ManagedRuntime<Coach, unknown>;
  readonly #api: (request: Request) => Promise<Response>;
  // In memory: a flood keeps the object there, and one that was evicted had no flood.
  #window = { minute: 0, requests: 0 };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const { storage } = ctx;
    const host = Layer.mergeAll(
      SqliteClient.layer({ db: storage.sql, storage }),
      Layer.succeed(Alarm, {
        set: (at) =>
          Effect.promise(() => (at === null ? storage.deleteAlarm() : storage.setAlarm(at))),
      }),
      Layer.succeed(Events, { publish: (event) => Effect.sync(() => this.#broadcast(event)) }),
      Layer.unwrap(
        Effect.map(coaching(env), ({ settings, shared, models }) =>
          Layer.mergeAll(
            Layer.succeed(Settings, settings),
            Layer.succeed(SharedBudget, shared),
            layerModel(...models),
          ),
        ),
      ),
    );
    const coach = Coach.layer.pipe(Layer.provide(host));
    this.#runtime = ManagedRuntime.make(coach);
    // One memo map, so the API and the alarm share one coach.
    this.#api = HttpRouter.toWebHandler(layerApi.pipe(Layer.provide(coach)), {
      memoMap: this.#runtime.memoMap,
      disableLogger: true,
    }).handler;

    // Answers the clients' keep-alive without waking a hibernating object.
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(
        JSON.stringify({ type: "ping" } satisfies ClientMessage),
        text({ type: "pong" }),
      ),
    );
    // Nothing is delivered until the workspace is open; if it cannot open, the next event starts a new object.
    void ctx.blockConcurrencyWhile(() => this.#runtime.context());
  }

  override alarm(): Promise<void> {
    return this.#runtime.runPromise(Effect.flatMap(Coach, (coach) => coach.wake));
  }

  /** Counts a request; false when this workspace has had too many in this minute. */
  #admit(): boolean {
    const minute = Math.floor(Date.now() / 60_000);
    if (this.#window.minute !== minute) this.#window = { minute, requests: 0 };
    return ++this.#window.requests <= REQUESTS_PER_MINUTE;
  }

  override async fetch(request: Request): Promise<Response> {
    if (!this.#admit()) return apiError("rate_limited", TOO_MANY);
    return request.headers.get("Upgrade")?.toLowerCase() === "websocket"
      ? this.#acceptSocket(request)
      : this.#api(request);
  }

  /** Runs a tool for one of the user's agents. `input` has been checked against the tool's schema (mcp.ts). */
  async runTool(agentName: string, tool: ToolName, input: unknown) {
    if (!this.#admit()) return { ok: false, answer: TOO_MANY };
    const run = TOOLS[tool].run as (input: unknown) => ReturnType<(typeof TOOLS)[ToolName]["run"]>;
    return this.#runtime.runPromise(
      run(input).pipe(
        Effect.map((answer) => ({ ok: true, answer: JSON.stringify(answer) })),
        Effect.catch(({ error }) => Effect.succeed({ ok: false, answer: error.message })),
        Effect.provideService(Agent, { name: agentName }),
      ),
    );
  }

  // -------------------------------------------------------------------------------------------------------------
  // WebSockets (hibernatable): a snapshot on connect, then one event per change.

  async #acceptSocket(request: Request): Promise<Response> {
    const protocol = new URL(request.url).searchParams.get("protocol");
    if (protocol !== String(PROTOCOL_VERSION)) {
      return apiError(
        "bad_request",
        `Unsupported protocol; this server speaks ${PROTOCOL_VERSION}`,
      );
    }
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS)
      return apiError("rate_limited", "This workspace is open in too many places.");
    const { 0: client, 1: server } = new WebSocketPair();
    const { tag, expiresAt } = admission(request);
    this.ctx.acceptWebSocket(server, [tag]);
    server.serializeAttachment({ expiresAt });
    server.send(await this.#hello());
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Closes the sockets that a session let in, or, with null, the anonymous cookie. */
  closeSockets(sessionId: string | null): void {
    for (const socket of this.ctx.getWebSockets(socketTag(sessionId))) closeSocket(socket);
  }

  #hello(): Promise<string> {
    return this.#runtime.runPromise(
      Effect.map(
        Effect.flatMap(Coach, (coach) => coach.snapshot),
        (snapshot) => text({ type: "hello", protocol: PROTOCOL_VERSION, snapshot }),
      ),
    );
  }

  #broadcast(message: ServerMessage): void {
    const payload = text(message);
    for (const socket of openSockets(this.ctx.getWebSockets(), Date.now())) socket.send(payload);
  }

  override async webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (openSockets([socket], Date.now()).length === 0) return;
    // A client that asks this often is broken; it may connect again.
    if (!this.#admit()) return socket.close(1008, TOO_MANY);
    const message = decodeMessage(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    if (message._tag === "Failure") {
      socket.send(text({ type: "error", error: invalidInput(message.failure) }));
      return;
    }
    switch (message.success.type) {
      case "ping":
        return socket.send(text({ type: "pong" }));
      case "resync":
        return socket.send(await this.#hello());
    }
  }

  override webSocketClose(socket: WebSocket, code: number, reason: string): void {
    // 1005 and 1006 describe a close without a frame; they cannot be sent back.
    if (code !== 1005 && code !== 1006) socket.close(code, reason);
  }
}
