import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as Schema from "effect/Schema";

import {
  BudgetStatus,
  CareTimer,
  EstimateMinutes,
  HexColor,
  Hype,
  Id,
  Nudge,
  Session,
  Task,
  TaskNotes,
  TaskStatus,
  TaskTitle,
  TimerIcon,
  TimerInstructions,
  TimerInterval,
  TimerLabel,
  TimerPurpose,
  TurnLogEntry,
} from "./domain.ts";
import { failure } from "./errors.ts";

/** Bumped on any breaking change to the HTTP API or the WebSocket messages. */
export const PROTOCOL_VERSION = 2;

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
});
export type CreateTaskBody = typeof CreateTaskBody.Type;

export const UpdateTaskBody = Schema.Struct({
  title: optional(Schema.Trim.pipe(Schema.decodeTo(TaskTitle))),
  notes: optional(TaskNotes),
  status: optional(TaskStatus),
  estimateMinutes: optional(Schema.NullOr(EstimateMinutes)),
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
  tasks: Schema.Array(Task),
  timers: Schema.Array(CareTimer),
  session: Schema.NullOr(Session),
  /** Nudges of the current or most recent session, newest last. */
  nudges: Schema.Array(Nudge),
  hypes: Schema.Array(Hype),
  budget: BudgetStatus,
});
export type Snapshot = typeof Snapshot.Type;

export const TurnLogResponse = Schema.Struct({ turns: Schema.Array(TurnLogEntry) });

const BadRequest = failure("bad_request", 400);
const NotFound = failure("not_found", 404);
const LimitReached = failure("limit_reached", 409);
const NoActiveSession = failure("no_active_session", 409);

/** Turns a request that does not match the contract into a `bad_request` that names the fields. */
export class InvalidRequests extends HttpApiMiddleware.Service<InvalidRequests>()(
  "@vitask/protocol/InvalidRequests",
  { error: BadRequest },
) {}

const params = { id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/)) };
const created = HttpApiSchema.status(201);

/** Everything a user can do in their workspace. Health and sign-in are the Worker's own and not listed here. */
export const WorkspaceApi = HttpApi.make("vitask")
  .add(
    HttpApiGroup.make("workspace", { topLevel: true }).add(
      HttpApiEndpoint.get("snapshot", "/snapshot", { success: Snapshot }),
      HttpApiEndpoint.get("turns", "/turns", {
        query: {
          limit: optional(
            Schema.FiniteFromString.check(
              Schema.isInt(),
              Schema.isBetween({ minimum: 1, maximum: 500 }),
            ),
          ),
        },
        success: TurnLogResponse,
      }),
      HttpApiEndpoint.post("startSession", "/session/start", { success: Session }),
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
  )
  .middleware(InvalidRequests)
  .prefix("/api")
  .annotate(HttpApi.ParseOptions, STRICT)
  .annotate(HttpApi.HeadersParseOptions, {});
