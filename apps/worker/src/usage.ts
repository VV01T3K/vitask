// Limits for the deployment as a whole, counted in D1 because no single workspace object sees the other ones.
import { normalizeIP } from "@better-auth/core/utils/ip";
import { BudgetRefused, type SharedBudget } from "@vitask/coach";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { hmac } from "./identity.ts";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const AI_TOKENS = "ai-tokens";
/** Enough for an office or a class behind one address, and too few to be worth a script. */
const NEW_WORKSPACES_PER_HOUR = 20;

/** The visitor's address, as Cloudflare or Caddy gives it. One IPv6 customer has a whole /64, which counts as one. */
function addressOf(request: Request): string | undefined {
  const address = request.headers.get("CF-Connecting-IP");
  return address ? normalizeIP(address, { ipv6Subnet: 64 }) : undefined;
}

/** Stands for the visitor's address. Workspaces keep it, and an address itself is personal data. */
export async function visitorOf(request: Request, secret: string): Promise<string | undefined> {
  const address = addressOf(request);
  return address === undefined ? undefined : hmac(secret, `address:${address}`);
}

const VISITOR = "X-Vitask-Visitor";

/** The request for the workspace object, saying whom its AI use counts for. Replaces what the client sent. */
export function countFor(visitor: string | undefined, request: Request): Request {
  const headers = new Headers(request.headers);
  if (visitor === undefined) headers.delete(VISITOR);
  else headers.set(VISITOR, visitor);
  return new Request(request, { headers });
}

/** Reads what `countFor` wrote. */
export const countedFor = (request: Request) => request.headers.get(VISITOR) ?? undefined;

type Count = { readonly key: string; readonly period: number };

/** Adds `amount` if the total stays within `limit`; one statement, so requests that race cannot pass it together. */
async function take(
  db: D1Database,
  { key, period }: Count,
  amount: number,
  limit: number,
): Promise<boolean> {
  const taken = await db
    .prepare(
      `INSERT INTO usage (key, period, amount) SELECT ?1, ?2, ?3 WHERE ?3 <= ?4
       ON CONFLICT (key, period) DO UPDATE SET amount = amount + excluded.amount
       WHERE amount + excluded.amount <= ?4 RETURNING amount`,
    )
    .bind(key, period, amount, limit)
    .first();
  return taken !== null;
}

const giveBack = (db: D1Database, { key, period }: Count, amount: number) =>
  db
    .prepare("UPDATE usage SET amount = max(0, amount - ?3) WHERE key = ?1 AND period = ?2")
    .bind(key, period, amount)
    .run();

/**
 * The AI budget of a UTC day for every workspace together, and the share of it that one address may use: opening more
 * workspaces gives nobody more. `address` tells who a workspace's requests count for; without one, only the total counts.
 */
export function sharedBudget(
  db: D1Database,
  limits: { readonly total: number; readonly perAddress: number },
  address: () => string | undefined,
): typeof SharedBudget.Service {
  return {
    reserve: Effect.fnUntraced(function* (tokens) {
      const now = yield* Clock.currentTimeMillis;
      const period = now - (now % DAY_MS);
      const visitor = address();
      const total = { key: AI_TOKENS, period };
      const own = visitor === undefined ? undefined : { key: `${AI_TOKENS}:${visitor}`, period };
      const reserved = yield* Effect.promise(async () => {
        // The visitor's share first, so that one who has none left takes nothing from the others.
        if (own && !(await take(db, own, tokens, limits.perAddress))) return null;
        if (!(await take(db, total, tokens, limits.total))) {
          if (own) await giveBack(db, own, tokens);
          return null;
        }
        return {
          giveBack: (unused: number) =>
            Effect.promise(() =>
              Promise.all([total, ...(own ? [own] : [])].map((c) => giveBack(db, c, unused))),
            ),
        };
      });
      return (
        reserved ??
        (yield* new BudgetRefused({
          message: "Today's AI budget of the app, or of your network, is spent.",
        }))
      );
    }),
  };
}

/**
 * Deletes the agents' apps that introduced themselves over a day ago and that no user allows now. One that still has its
 * old registration introduces itself again.
 */
export async function deleteUnusedClients(db: D1Database, now: number): Promise<void> {
  await db
    .prepare(
      `DELETE FROM oauthClient WHERE createdAt < ? AND NOT EXISTS
       (SELECT 1 FROM oauthConsent WHERE oauthConsent.clientId = oauthClient.clientId)`,
    )
    // How Better Auth writes dates.
    .bind(new Date(now - DAY_MS).toISOString())
    .run();
}

/** Whether this visitor's address may open another workspace. Without an address, as in development, it may. */
export async function mayOpenWorkspace(
  request: Request,
  db: D1Database,
  now: number,
): Promise<boolean> {
  const address = addressOf(request);
  if (address === undefined) return true;
  const period = now - (now % HOUR_MS);
  const key = `workspaces:${address}`;
  const [allowed] = await Promise.all([
    take(db, { key, period }, 1, NEW_WORKSPACES_PER_HOUR),
    // Old counts are of no use, and addresses are personal data.
    db
      .prepare("DELETE FROM usage WHERE period < ?")
      .bind(now - DAY_MS)
      .run(),
    deleteUnusedClients(db, now),
  ]);
  return allowed;
}
