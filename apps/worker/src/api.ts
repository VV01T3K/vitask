import { Coach } from "@vitask/coach";
import {
  type ApiError,
  type ErrorCode,
  invalidInput,
  InvalidRequests,
  WorkspaceApi,
} from "@vitask/protocol";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import { isHttpServerError } from "effect/http/HttpServerError";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";

const Workspace = HttpApiBuilder.group(
  WorkspaceApi,
  "workspace",
  Effect.fnUntraced(function* (handlers) {
    const coach = yield* Coach;
    return handlers.handleAll({
      snapshot: () => coach.snapshot,
      turns: ({ query }) => Effect.map(coach.turns(query.limit ?? 100), (turns) => ({ turns })),
      startSession: () => coach.startSession(),
      endSession: () => coach.endSession(),
    });
  }),
);

const Tasks = HttpApiBuilder.group(
  WorkspaceApi,
  "tasks",
  Effect.fnUntraced(function* (handlers) {
    const coach = yield* Coach;
    return handlers.handleAll({
      create: ({ payload }) => coach.createTask(payload),
      split: ({ payload }) => Effect.map(coach.splitNotes(payload), (added) => ({ added })),
      update: ({ params, payload }) => coach.updateTask(params.id, payload),
      breakDown: ({ params }) => Effect.map(coach.breakDown(params.id), (added) => ({ added })),
      complete: ({ params }) => coach.updateTask(params.id, { status: "done" }),
      remove: ({ params }) => coach.deleteTask(params.id),
    });
  }),
);

const Timers = HttpApiBuilder.group(
  WorkspaceApi,
  "timers",
  Effect.fnUntraced(function* (handlers) {
    const coach = yield* Coach;
    return handlers.handleAll({
      create: ({ payload }) => coach.createTimer(payload),
      update: ({ params, payload }) => coach.updateTimer(params.id, payload),
      remove: ({ params }) => coach.deleteTimer(params.id),
    });
  }),
);

const Nudges = HttpApiBuilder.group(
  WorkspaceApi,
  "nudges",
  Effect.fnUntraced(function* (handlers) {
    const coach = yield* Coach;
    return handlers.handleAll({ dismiss: ({ params }) => coach.dismissNudge(params.id) });
  }),
);

const Changes = HttpApiBuilder.group(
  WorkspaceApi,
  "changes",
  Effect.fnUntraced(function* (handlers) {
    const coach = yield* Coach;
    return handlers.handleAll({
      list: ({ query }) =>
        Effect.map(coach.changes(query.limit ?? 100), (changes) => ({ changes })),
      undo: ({ params }) => coach.undoChange(params.id),
    });
  }),
);

const InvalidRequestsLive = HttpApiMiddleware.layerSchemaErrorTransform(InvalidRequests, (error) =>
  error.kind === "Params" || error.kind === "Query" || error.kind === "Payload"
    ? Effect.fail({ error: invalidInput(error.cause) })
    : Effect.fail(error),
);

const MAX_BODY = ByteSize.kibibytes(64);

const error = (status: number, code: ErrorCode, message: string) =>
  HttpServerResponse.jsonUnsafe({ error: { code, message } } satisfies ApiError, { status });

/** Keeps every answer in the contract's shape: also when a body is too long, or when something breaks. */
const Guard = HttpRouter.middleware(
  (handler) =>
    handler.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY),
      Effect.catchDefect((defect) =>
        // How the HTTP API reports a body it could not read.
        isHttpServerError(defect) && defect.reason._tag === "RequestParseError"
          ? Effect.succeed(error(400, "bad_request", "The request body is unreadable or too long."))
          : Effect.as(
              Effect.logError("The request failed", defect),
              error(500, "internal", "Something went wrong."),
            ),
      ),
    ),
  { global: true },
);

const NoSuchEndpoint = HttpRouter.add("*", "/api/*", error(404, "not_found", "No such endpoint"));

/** The workspace's HTTP API, over whatever `Coach` it is given. */
export const layerApi = Layer.mergeAll(
  HttpApiBuilder.layer(WorkspaceApi),
  NoSuchEndpoint,
  Guard,
).pipe(
  Layer.provide([Workspace, Tasks, Timers, Nudges, Changes]),
  Layer.provide(InvalidRequestsLive),
  Layer.provide(HttpServer.layerServices),
);
