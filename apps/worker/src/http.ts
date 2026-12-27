import type { ApiError, ErrorCode } from "@vitask/protocol";

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden_origin: 403,
  not_found: 404,
  no_active_session: 409,
  limit_reached: 409,
  conflict: 409,
  internal: 500,
};

export function apiError(code: ErrorCode, message: string): Response {
  return Response.json({ error: { code, message } } satisfies ApiError, { status: STATUS[code] });
}

/**
 * Same-origin policy for state-changing requests and WebSocket upgrades: a browser always sends `Origin` there, so
 * a foreign one is refused. Requests without `Origin` come from non-browser clients, which cookies-based CSRF cannot
 * reach. `allowed` holds the app's public origin, because behind a TLS proxy the request itself arrives as http.
 */
export function originAllowed(request: Request, allowed: readonly string[]): boolean {
  const origin = request.headers.get("Origin");
  if (origin === null) return request.headers.get("Sec-Fetch-Site") !== "cross-site";
  return origin === new URL(request.url).origin || allowed.includes(origin);
}
