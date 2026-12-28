// Limits for the deployment as a whole, counted in D1 because no single workspace object sees the other ones.
import { normalizeIP } from "@better-auth/core/utils/ip";
import type { SharedBudget } from "@vitask/coach";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const AI_TOKENS = "ai-tokens";
/** Enough for an office or a class behind one address, and too few to be worth a script. */
const NEW_WORKSPACES_PER_HOUR = 20;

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

/** The AI budget of a UTC day for every workspace together. */
export function sharedBudget(db: D1Database, dailyTokens: number): typeof SharedBudget.Service {
  const today = Effect.map(Clock.currentTimeMillis, (now) => now - (now % DAY_MS));
  return {
    reserve: (tokens) =>
      Effect.flatMap(today, (period) =>
        Effect.promise(() => take(db, { key: AI_TOKENS, period }, tokens, dailyTokens)),
      ),
    // After midnight this finds the new day's row, or none, and the old day no longer matters.
    giveBack: (tokens) =>
      Effect.flatMap(today, (period) =>
        Effect.promise(() =>
          db
            .prepare("UPDATE usage SET amount = max(0, amount - ?3) WHERE key = ?1 AND period = ?2")
            .bind(AI_TOKENS, period, tokens)
            .run(),
        ),
      ),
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
  const address = request.headers.get("CF-Connecting-IP");
  if (!address) return true;
  const period = now - (now % HOUR_MS);
  // One IPv6 customer has a whole /64.
  const key = `workspaces:${normalizeIP(address, { ipv6Subnet: 64 })}`;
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
