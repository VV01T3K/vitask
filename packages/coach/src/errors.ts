import type { ErrorCode } from "@vitask/protocol";

/** Groq names the deployer's account (`org_...`) in its error bodies. */
const ACCOUNT_ID = /\borg_[A-Za-z0-9]+/g;

/** Provider error text that visitors, logs and reports may see: the reason, without the deployer's account id. */
export function redactAccount(text: string): string {
  return text.replace(ACCOUNT_ID, "org_[redacted]");
}

/** A refusal the UI can show; hosts map `code` to an HTTP status and the protocol's `ApiError`. */
export class CoachError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "CoachError";
    this.code = code;
  }
}
