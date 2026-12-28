import type { ApiError, ErrorCode } from "@vitask/protocol";

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden_origin: 403,
  not_found: 404,
  no_active_session: 409,
  limit_reached: 409,
  conflict: 409,
  rate_limited: 429,
  internal: 500,
};

export function apiError(code: ErrorCode, message: string): Response {
  return Response.json({ error: { code, message } } satisfies ApiError, { status: STATUS[code] });
}

/**
 * Same-origin policy for state-changing requests and WebSocket upgrades: a browser always sends `Origin` there, so
 * a foreign one is refused. Requests without `Origin` come from non-browser clients, which cookies-based CSRF cannot
 * reach. `allowed` holds the app's configured origins; the address the request came in on proves nothing.
 */
export function originAllowed(request: Request, allowed: readonly string[]): boolean {
  const origin = request.headers.get("Origin");
  if (origin === null) return request.headers.get("Sec-Fetch-Site") !== "cross-site";
  return allowed.includes(origin);
}

/** The request with its body read, or undefined when that is longer than `max` bytes. */
export async function withBodyUpTo(max: number, request: Request): Promise<Request | undefined> {
  if (!request.body) return request;
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Counted as it comes in: the length a client announces is optional.
  for await (const chunk of request.body as ReadableStream<Uint8Array>) {
    size += chunk.byteLength;
    if (size > max) return undefined;
    chunks.push(chunk);
  }
  return new Request(request, {
    method: request.method,
    body: await new Blob(chunks).arrayBuffer(),
  });
}

/**
 * What browsers and caches may do with an answer of the Worker. Answers are personal unless they say otherwise, so
 * they are not stored. The web app's own files get their headers from apps/web/public/_headers.
 */
export function withSecurityHeaders(response: Response, appUrl: string): Response {
  if (response.webSocket) return response;
  const headers = new Headers(response.headers);
  if (!headers.has("Cache-Control")) headers.set("Cache-Control", "private, no-store");
  if (!headers.has("Content-Security-Policy"))
    headers.set("Content-Security-Policy", "frame-ancestors 'none'");
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  if (!headers.has("Referrer-Policy"))
    headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  // Holds for the whole host, so it is left out on localhost, where other apps run on http.
  // The address may be wrong or missing: then this answer says so.
  const app = URL.parse(appUrl);
  if (app?.protocol === "https:" && app.hostname !== "localhost")
    headers.set("Strict-Transport-Security", "max-age=31536000");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
