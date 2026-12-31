import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as Schema from "effect/Schema";

import {
  AgentChange,
  BudgetStatus,
  CareTimer,
  ConnectedAgent,
  EstimateMinutes,
  HexColor,
  Hype,
  Id,
  LIMITS,
  NextTask,
  Nudge,
  Session,
  Task,
  TaskNotes,
  TaskSize,
  TaskStatus,
  TaskTiming,
  TaskTitle,
  TimerIcon,
  TimerInstructions,
  TimerInterval,
  TimerLabel,
  TimerPurpose,
  Timestamp,
  TurnLogEntry,
  Urgency,
} from "./domain.ts";
import { failure } from "./errors.ts";

/** Bumped on any breaking change to the HTTP API or the WebSocket messages. */
export const PROTOCOL_VERSION = 3;

/** Bodies are closed: a field this contract does not know is an error, on both sides. */
export const STRICT = { onExcessProperty: "error" } as const;

const notEmpty = Schema.makeFilter<object>((body) =>
  Object.keys(body).length > 0 ? undefined : "Nothing to update",
);
const optional = Schema.optionalKey;

export const CreateTaskBody = Schema.Struct({
  /**
   * Chosen by the client, so its optimistic copy and the server's `task.upserted` are the same task whichever
   * arrives first. Creating an id that exists returns that task (a retry is safe).
   */
  id: optional(Schema.String.check(Schema.isPattern(/^task_[\w-]{8,59}$/))),
  title: Schema.Trim.pipe(Schema.decodeTo(TaskTitle)),
  notes: optional(TaskNotes),
  parentId: optional(Schema.NullOr(Id)),
  estimateMinutes: optional(Schema.NullOr(EstimateMinutes)),
  urgency: optional(Schema.NullOr(Urgency)),
});
export type CreateTaskBody = typeof CreateTaskBody.Type;

/** Loose notes for the coach to split into tasks. Sending an `id` again adds nothing twice. */
export const SplitBody = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^dump_[\w-]{8,59}$/)),
  text: Schema.Trim.pipe(
    Schema.decodeTo(
      Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(LIMITS.dumpText),
        Schema.makeFilter((text) =>
          text.split("\n").length <= LIMITS.dumpItems
            ? undefined
            : `At most ${LIMITS.dumpItems} lines at once`,
        ),
      ),
    ),
  ),
});
export type SplitBody = typeof SplitBody.Type;
/** How many tasks and steps came out. They arrive over the WebSocket, with the change that undoes them. */
export const SplitResponse = Schema.Struct({ added: Schema.Finite });

export const UpdateTaskBody = Schema.Struct({
  title: optional(Schema.Trim.pipe(Schema.decodeTo(TaskTitle))),
  notes: optional(TaskNotes),
  status: optional(TaskStatus),
  estimateMinutes: optional(Schema.NullOr(EstimateMinutes)),
  urgency: optional(Schema.NullOr(Urgency)),
  order: optional(Schema.Finite),
}).check(notEmpty);
export type UpdateTaskBody = typeof UpdateTaskBody.Type;

const timerFields = {
  label: Schema.Trim.pipe(Schema.decodeTo(TimerLabel)),
  purpose: optional(TimerPurpose),
  instructions: optional(TimerInstructions),
  intervalSeconds: TimerInterval,
  enabled: optional(Schema.Boolean),
  icon: optional(TimerIcon),
  color: optional(HexColor),
};

export const CreateTimerBody = Schema.Struct(timerFields);
export type CreateTimerBody = typeof CreateTimerBody.Type;

export const UpdateTimerBody = Schema.Struct({
  ...timerFields,
  label: optional(timerFields.label),
  intervalSeconds: optional(TimerInterval),
}).check(notEmpty);
export type UpdateTimerBody = typeof UpdateTimerBody.Type;

export const Snapshot = Schema.Struct({
  protocol: Schema.Literal(PROTOCOL_VERSION),
  /** The server's clock when it took this, to count down to its times on a computer whose own clock is off. */
  now: Timestamp,
  tasks: Schema.Array(Task),
  timers: Schema.Array(CareTimer),
  session: Schema.NullOr(Session),
  /** Nudges of the current or most recent session, newest last. */
  nudges: Schema.Array(Nudge),
  hypes: Schema.Array(Hype),
  sizes: Schema.Array(TaskSize),
  timings: Schema.Array(TaskTiming),
  /** For the current or most recent session, if a task stood out when it started. */
  next: Schema.NullOr(NextTask),
  budget: BudgetStatus,
});
export type Snapshot = typeof Snapshot.Type;

export const TurnLogResponse = Schema.Struct({ turns: Schema.Array(TurnLogEntry) });

export const AgentChangesResponse = Schema.Struct({ changes: Schema.Array(AgentChange) });
/** `GET /api/agents`: the Worker answers it from the accounts database, not the workspace. */
export const ConnectedAgentsResponse = Schema.Struct({ agents: Schema.Array(ConnectedAgent) });

/** `/api/human`: whether the workspace still needs a check that its visitor is human, before the coach uses AI for it. */
export const HUMAN_PATH = "/api/human";
/** The answer to `GET`: the public key to run the check with, or null when none is needed. */
export const HumanCheck = Schema.Struct({ siteKey: Schema.NullOr(Schema.String) });
export type HumanCheck = typeof HumanCheck.Type;
/** The body of `POST`: what the check gave the page. */
export const HumanProof = Schema.Struct({
  token: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
});

const BadRequest = failure("bad_request", 400);
const NotFound = failure("not_found", 404);
const LimitReached = failure("limit_reached", 409);
const Conflict = failure("conflict", 409);
const NoActiveSession = failure("no_active_session", 409);

/** Turns a request that does not match the contract into a `bad_request` that names the fields. */
export class InvalidRequests extends HttpApiMiddleware.Service<InvalidRequests>()(
  "@vitask/protocol/InvalidRequests",
  { error: BadRequest },
) {}

const limit = {
  limit: optional(
    Schema.FiniteFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 500 })),
  ),
};
const params = { id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/)) };
const created = HttpApiSchema.status(201);

/** Everything a user can do in their workspace. Health, sign-in and connected agents are the Worker's own. */
export const WorkspaceApi = HttpApi.make("vitask")
  .add(
    HttpApiGroup.make("workspace", { topLevel: true }).add(
      HttpApiEndpoint.get("snapshot", "/snapshot", { success: Snapshot }),
      HttpApiEndpoint.get("turns", "/turns", {
        query: limit,
        success: TurnLogResponse,
      }),
      HttpApiEndpoint.post("startSession", "/session/start", {
        success: Session,
        error: Conflict,
      }),
      HttpApiEndpoint.post("endSession", "/session/end", {
        success: Session,
        error: NoActiveSession,
      }),
    ),
    HttpApiGroup.make("tasks")
      .add(
        HttpApiEndpoint.post("create", "/", {
          payload: CreateTaskBody,
          success: Task.pipe(created),
          error: [NotFound, LimitReached],
        }),
        HttpApiEndpoint.post("split", "/split", {
          payload: SplitBody,
          success: SplitResponse,
          error: LimitReached,
        }),
        HttpApiEndpoint.patch("update", "/:id", {
          params,
          payload: UpdateTaskBody,
          success: Task,
          error: NotFound,
        }),
        HttpApiEndpoint.post("complete", "/:id/complete", {
          params,
          success: Task,
          error: NotFound,
        }),
        HttpApiEndpoint.post("breakDown", "/:id/steps", {
          params,
          success: SplitResponse,
          error: [NotFound, LimitReached],
        }),
        HttpApiEndpoint.delete("remove", "/:id", {
          params,
          success: HttpApiSchema.NoContent,
          error: NotFound,
        }),
      )
      .prefix("/tasks"),
    HttpApiGroup.make("timers")
      .add(
        HttpApiEndpoint.post("create", "/", {
          payload: CreateTimerBody,
          success: CareTimer.pipe(created),
          error: [BadRequest, LimitReached],
        }),
        HttpApiEndpoint.patch("update", "/:id", {
          params,
          payload: UpdateTimerBody,
          success: CareTimer,
          error: [BadRequest, NotFound],
        }),
        HttpApiEndpoint.delete("remove", "/:id", {
          params,
          success: HttpApiSchema.NoContent,
          error: NotFound,
        }),
      )
      .prefix("/timers"),
    HttpApiGroup.make("nudges")
      .add(
        HttpApiEndpoint.post("dismiss", "/:id/dismiss", {
          params,
          success: Nudge,
          error: NotFound,
        }),
      )
      .prefix("/nudges"),
    HttpApiGroup.make("changes")
      .add(
        HttpApiEndpoint.get("list", "/", { query: limit, success: AgentChangesResponse }),
        HttpApiEndpoint.post("undo", "/:id/undo", {
          params,
          success: AgentChange,
          error: [NotFound, Conflict],
        }),
      )
      .prefix("/changes"),
  )
  .middleware(InvalidRequests)
  .prefix("/api")
  .annotate(HttpApi.ParseOptions, STRICT)
  .annotate(HttpApi.HeadersParseOptions, {});
