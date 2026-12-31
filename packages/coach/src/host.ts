import type { ServerEvent } from "@vitask/protocol";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

/**
 * The one durable timer of a workspace: a Durable Object's alarm. Setting it replaces the previous time; `null` clears
 * it. When it goes off, the host runs `Coach.wake`, and again if that fails.
 */
export class Alarm extends Context.Service<
  Alarm,
  { readonly set: (at: number | null) => Effect.Effect<void> }
>()("@vitask/coach/Alarm") {}

/** Why there is no AI for a request now. The user sees `message` in the activity log. */
export class BudgetRefused extends Data.TaggedError("BudgetRefused")<{
  readonly message: string;
}> {}

export type Reservation = { readonly giveBack: (tokens: number) => Effect.Effect<void> };

/**
 * The AI budget that all workspaces of a deployment share, so that no number of them can spend more than the deployment
 * allows. A request first reserves the most it may cost and then gives back what it did not use. A host may also limit how
 * much of it one visitor gets. One that provides nothing sets no limit.
 */
export const SharedBudget = Context.Reference<{
  /** Sets tokens aside, or says why not. */
  readonly reserve: (tokens: number) => Effect.Effect<Reservation, BudgetRefused>;
}>("@vitask/coach/SharedBudget", {
  defaultValue: () => ({ reserve: () => Effect.succeed({ giveBack: () => Effect.void }) }),
});

/** Pushes a change to every connected client. */
export class Events extends Context.Service<
  Events,
  { readonly publish: (event: ServerEvent) => Effect.Effect<void> }
>()("@vitask/coach/Events") {}

/** Where the user is, as an IANA time zone: it says when their days begin. */
export const TimeZone = Context.Reference<Effect.Effect<string>>("@vitask/coach/TimeZone", {
  defaultValue: () => Effect.succeed("UTC"),
});
