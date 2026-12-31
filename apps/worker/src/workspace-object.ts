import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import {
  Agent,
  Alarm,
  BudgetRefused,
  Coach,
  Decisions,
  Events,
  layerModel,
  Settings,
  SharedBudget,
  TimeZone,
} from "@vitask/coach";
import {
  ClientMessage,
  HUMAN_PATH,
  invalidInput,
  PROTOCOL_VERSION,
  type ServerMessage,
  STRICT,
  WS_PATH,
} from "@vitask/protocol";
import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";

import { layerApi } from "./api.ts";
import { applyMigrations } from "./d1-migrations.ts";
import { type Env, workspaceSettings } from "./env.ts";
import { Expiry } from "./expiry.ts";
import { apiError } from "./http.ts";
import { Human } from "./human.ts";
import { admission, closeSocket, openSockets, socketTag } from "./sockets.ts";
import { type ToolName, TOOLS } from "./tools.ts";
import { countedFor, sharedBudget } from "./usage.ts";

const decodeMessage = Schema.decodeUnknownResult(Schema.fromJsonString(ClientMessage), STRICT);
const text = (message: ServerMessage) => JSON.stringify(message);

/** Far more than a person with a few tabs needs, or their agents. */
const REQUESTS_PER_MINUTE = 300;
const MAX_SOCKETS = 30;
/** Whom the workspace's AI use counts for. Stored, because timers go on while nobody is there. */
const VISITOR = "visitor";
const NOT_CHECKED = "The coach uses AI once the check that you are human has passed.";
const TOO_MANY = "Too many requests. Wait a minute and try again.";

type OpenCoach = {
  readonly runtime: ManagedRuntime.ManagedRuntime<Coach, unknown>;
  readonly api: {
    readonly handler: (request: Request) => Promise<Response>;
    readonly dispose: () => Promise<void>;
  };
};

/** Where the kv keeps the user's time zone. */
const TIME_ZONE = "timezone";
const isTimeZone = (name: string) => {
  try {
    return Boolean(new Intl.DateTimeFormat("en", { timeZone: name }));
  } catch {
    return false;
  }
};

/**
 * One user's agent: a `Coach` on this object's own SQLite database, with the object's alarm as its clock and the open
 * WebSockets as its audience. Everything durable is in the database, so the object can be evicted at any moment.
 */
export class WorkspaceObject extends DurableObject<Env> {
  readonly #settings: Effect.Success<ReturnType<typeof workspaceSettings>>;
  readonly #expiry: Expiry;
  readonly #human: Human;
  #coach: OpenCoach;
  // In memory: a flood keeps the object there, and one that was evicted had no flood.
  #window = { minute: 0, user: 0, agents: 0 };
  /**
   * What no longer lets anyone in. In memory is enough: the Worker checks this in the database too, so it only matters
   * for a connection that was checked just before the end and arrives here just after it.
   */
  readonly #ended = new Set<string>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#settings = Effect.runSync(workspaceSettings(env));
    this.#expiry = new Expiry({
      kv: ctx.storage.kv,
      db: env.DB,
      id: ctx.id.name,
      lifetimeMs: this.#settings.lifetimeMs,
    });
    this.#human = new Human(ctx.storage.kv, this.#settings.turnstile);
    this.#coach = this.#open();

    // Answers the clients' keep-alive without waking a hibernating object.
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(
        JSON.stringify({ type: "ping" } satisfies ClientMessage),
        text({ type: "pong" }),
      ),
    );
    // Nothing is delivered until the workspace is open; if it cannot open, the next event starts a new object.
    void ctx.blockConcurrencyWhile(() => this.#coach.runtime.context());
  }

  /** The coach on this object's database, which it opens, or makes, when it is first used. */
  #open(): OpenCoach {
    const { storage } = this.ctx;
    const { settings, sharedTokens, models, decider } = this.#settings;
    const budget = sharedBudget(this.env.DB, sharedTokens, () => storage.kv.get<string>(VISITOR));
    const host = Layer.mergeAll(
      SqliteClient.layer({ db: storage.sql, storage }),
      Layer.succeed(Alarm, {
        // The object has one alarm, so it is also what ends the workspace.
        set: (at) =>
          Effect.promise(() =>
            storage.setAlarm(Math.min(at ?? Infinity, this.#expiry.at(Date.now()))),
          ),
      }),
      Layer.succeed(Events, { publish: (event) => Effect.sync(() => this.#broadcast(event)) }),
      Layer.succeed(Settings, settings),
      Layer.succeed(SharedBudget, {
        reserve: (tokens) =>
          Effect.suspend(() =>
            this.#human.passed
              ? budget.reserve(tokens)
              : Effect.fail(new BudgetRefused({ message: NOT_CHECKED })),
          ),
      }),
      Layer.succeed(Decisions, decider),
      Layer.succeed(
        TimeZone,
        Effect.sync(() => storage.kv.get<string>(TIME_ZONE) ?? "UTC"),
      ),
      layerModel(...models),
    );
    const coach = Coach.layer.pipe(Layer.provide(host));
    const runtime = ManagedRuntime.make(coach);
    // One memo map, so the API and the alarm share one coach.
    const api = HttpRouter.toWebHandler(layerApi.pipe(Layer.provide(coach)), {
      memoMap: runtime.memoMap,
      disableLogger: true,
    });
    return { runtime, api };
  }

  override async alarm(): Promise<void> {
    // After an update an alarm may come before the first request, which has the Worker do this.
    if (this.env.D1_MIGRATIONS === "apply") await applyMigrations(this.env.DB);
    const now = Date.now();
    const open = openSockets(this.ctx.getWebSockets(), now).length > 0;
    if (await this.#expiry.isOver(now, open)) return this.#deleteWorkspace();
    await this.#coach.runtime.runPromise(Effect.flatMap(Coach, (coach) => coach.wake));
  }

  /** Leaves nothing behind. Whoever still has the cookie finds a new workspace. */
  async #deleteWorkspace(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      await this.#coach.api.dispose();
      await this.#coach.runtime.dispose();
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.#coach = this.#open();
    });
  }

  /**
   * Counts a request, which is also a sign of use; false when there were too many in this minute. Agents have a count of
   * their own, so one that runs wild does not lock the user out.
   */
  #admit(who: "user" | "agents"): boolean {
    const now = Date.now();
    this.#expiry.used(now);
    const minute = Math.floor(now / 60_000);
    if (this.#window.minute !== minute) this.#window = { minute, user: 0, agents: 0 };
    return ++this.#window[who] <= REQUESTS_PER_MINUTE;
  }

  #countFor(visitor: string | undefined): void {
    const { kv } = this.ctx.storage;
    if (visitor !== undefined && visitor !== kv.get(VISITOR)) kv.put(VISITOR, visitor);
  }

  override async fetch(request: Request): Promise<Response> {
    if (!this.#admit("user")) return apiError("rate_limited", TOO_MANY);
    this.#countFor(countedFor(request));
    switch (new URL(request.url).pathname) {
      // The one path on which the Worker says what lets a connection in.
      case WS_PATH:
        return this.#acceptSocket(request);
      case HUMAN_PATH:
        return this.#human.answer(request);
      default:
        return this.#coach.api.handler(request);
    }
  }

  /** Runs a tool for one of the user's agents. `input` has been checked against the tool's schema (mcp.ts). */
  async runTool(agentName: string, tool: ToolName, input: unknown, visitor: string | undefined) {
    if (!this.#admit("agents")) return { ok: false, answer: TOO_MANY };
    // Many users' agents may come from one address, their maker's, so the user's own comes first.
    if (this.ctx.storage.kv.get(VISITOR) === undefined) this.#countFor(visitor);
    const run = TOOLS[tool].run as (input: unknown) => ReturnType<(typeof TOOLS)[ToolName]["run"]>;
    return this.#coach.runtime.runPromise(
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
    const { searchParams } = new URL(request.url);
    const protocol = searchParams.get("protocol");
    if (protocol !== String(PROTOCOL_VERSION)) {
      return apiError(
        "bad_request",
        `Unsupported protocol; this server speaks ${PROTOCOL_VERSION}`,
      );
    }
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS)
      return apiError("rate_limited", "This workspace is open in too many places.");
    const { tag, expiresAt } = admission(request);
    if (this.#ended.has(tag)) return apiError("unauthorized", "Sign-in changed");
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [tag]);
    server.serializeAttachment({ expiresAt });
    this.#moveTo(searchParams.get("timezone"));
    await this.#greet(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Remembers where the user is, for when nothing is connected. */
  #moveTo(timeZone: string | null): void {
    const { kv } = this.ctx.storage;
    if (timeZone && isTimeZone(timeZone) && timeZone !== kv.get(TIME_ZONE))
      kv.put(TIME_ZONE, timeZone);
  }

  /** Closes the sockets that a session let in, or, with null, the anonymous cookie. */
  closeSockets(sessionId: string | null): void {
    const tag = socketTag(sessionId);
    this.#ended.add(tag);
    for (const socket of this.ctx.getWebSockets(tag)) closeSocket(socket);
  }

  #greet(socket: WebSocket): Promise<void> {
    const workspaceId = this.ctx.id.name;
    if (workspaceId === undefined) throw new Error("The workspace object does not know its name");
    return this.#coach.runtime.runPromise(
      Coach.use((coach) =>
        coach.withSnapshot((snapshot) =>
          socket.send(text({ type: "hello", protocol: PROTOCOL_VERSION, workspaceId, snapshot })),
        ),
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
    if (!this.#admit("user")) return socket.close(1008, TOO_MANY);
    const message = decodeMessage(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    if (message._tag === "Failure") {
      socket.send(text({ type: "error", error: invalidInput(message.failure) }));
      return;
    }
    switch (message.success.type) {
      case "ping":
        return socket.send(text({ type: "pong" }));
      case "resync":
        return this.#greet(socket);
    }
  }

  override webSocketClose(socket: WebSocket, code: number, reason: string): void {
    // 1005 and 1006 describe a close without a frame; they cannot be sent back.
    if (code !== 1005 && code !== 1006) socket.close(code, reason);
  }
}
