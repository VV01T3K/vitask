import * as Effect from "effect/Effect";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

export const ErrorCode = Schema.Literals([
  "bad_request",
  "unauthorized",
  "forbidden_origin",
  "not_found",
  "no_active_session",
  "limit_reached",
  "conflict",
  "rate_limited",
  "internal",
]);
export type ErrorCode = typeof ErrorCode.Type;

const Issues = Schema.optionalKey(
  Schema.Array(Schema.Struct({ path: Schema.String, message: Schema.String })),
);

/** Every non-2xx JSON response, and the payload of a WebSocket `error` message. */
export const ApiError = Schema.Struct({
  error: Schema.Struct({ code: ErrorCode, message: Schema.String, issues: Issues }),
});
export type ApiError = typeof ApiError.Type;

/** `ApiError` with one code, as an endpoint declares it. */
export const failure = <const Code extends ErrorCode>(code: Code, status: number) =>
  Schema.Struct({
    error: Schema.Struct({ code: Schema.Literal(code), message: Schema.String, issues: Issues }),
  }).pipe(HttpApiSchema.status(status));

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

/** What a form or an API client can show about input that does not match a schema. */
export function invalidInput(error: Schema.SchemaError) {
  return {
    code: "bad_request" as const,
    message: "Invalid request",
    issues: formatIssues(error.issue).issues.map((issue) => ({
      path: (issue.path ?? [])
        .map((part) => String(typeof part === "object" ? part.key : part))
        .join("."),
      message: issue.message,
    })),
  };
}

/** Fails with an `ApiError` that says why the server will not do what was asked. */
export const refuse = <const Code extends ErrorCode>(code: Code, message: string) =>
  Effect.fail({ error: { code, message } });
