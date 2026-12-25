import type { UiError } from "../state/types.ts";

/** A sentence for the user, never raw JSON. */
export function describeError(error: UiError): string {
  switch (error.code) {
    case "bad_request":
      if (error.issues && error.issues.length > 0) {
        const issue = error.issues[0]!;
        return issue.path ? `${issue.path}: ${issue.message}` : issue.message;
      }
      return error.message;
    case "no_active_session":
      return "Start a session first.";
    case "network":
      return error.message;
    case "internal":
      return "Something went wrong on the server. Try again.";
    default:
      return error.message;
  }
}
