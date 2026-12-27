import type { AccountSession } from "./identity.ts";

// A live connection outlives the check that let it in, so the workspace object remembers what that was: a session, until
// it ends, or the anonymous cookie, until an account takes over the workspace. The Worker says so in these headers.
const SESSION = "X-Vitask-Session";
const EXPIRES = "X-Vitask-Session-Expires";
const ANONYMOUS = "anonymous";

/** The upgrade request for the workspace object, saying what lets it in. Replaces what the client sent. */
export function admit(request: Request, session: AccountSession | undefined): Request {
  const headers = new Headers(request.headers);
  headers.set(SESSION, session?.id ?? ANONYMOUS);
  headers.set(EXPIRES, session ? String(session.expiresAt) : "");
  return new Request(request, { headers });
}

/** Tags the sockets that a session let in, or, with null, the anonymous cookie. */
export const socketTag = (sessionId: string | null) => sessionId ?? ANONYMOUS;

type Admission = { readonly expiresAt: number | null };

/** Reads what `admit` wrote. */
export function admission(request: Request): Admission & { readonly tag: string } {
  const tag = request.headers.get(SESSION);
  if (!tag) throw new Error("A WebSocket upgrade has to come through the Worker");
  const expires = request.headers.get(EXPIRES);
  return { tag, expiresAt: expires ? Number(expires) : null };
}

/** The open sockets of `all`; those whose session has expired are closed, and may come back with a renewed one. */
export function openSockets(all: readonly WebSocket[], now: number): WebSocket[] {
  return all.filter((socket) => {
    // A socket that is closing stays in the list until its close handler ran, and `send` on it throws.
    if (socket.readyState !== WebSocket.OPEN) return false;
    const { expiresAt } = socket.deserializeAttachment() as Admission;
    if (expiresAt === null || now < expiresAt) return true;
    closeSocket(socket);
    return false;
  });
}

/** 4001: what let the connection in no longer does. */
export const closeSocket = (socket: WebSocket) => socket.close(4001, "Sign-in changed");
