import type { ServerEvent } from "@vitask/protocol";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * The one durable timer of a workspace: a Durable Object's alarm. Setting it replaces the previous time; `null` clears
 * it. When it goes off, the host runs `Coach.wake`, and again if that fails.
 */
export class Alarm extends Context.Service<
  Alarm,
  { readonly set: (at: number | null) => Effect.Effect<void> }
>()("@vitask/coach/Alarm") {}

/**
 * The AI budget that all workspaces of a deployment share, so that no number of them can spend more than the deployment
 * allows. A request first reserves the most it may cost and then gives back what it did not use. A host that provides
 * nothing sets no limit.
 */
export const SharedBudget = Context.Reference<{
  /** Sets tokens aside, or answers false when the day's budget has no room for them. */
  readonly reserve: (tokens: number) => Effect.Effect<boolean>;
  readonly giveBack: (tokens: number) => Effect.Effect<void>;
}>("@vitask/coach/SharedBudget", {
  defaultValue: () => ({ reserve: () => Effect.succeed(true), giveBack: () => Effect.void }),
});

/** Pushes a change to every connected client. */
export class Events extends Context.Service<
  Events,
  { readonly publish: (event: ServerEvent) => Effect.Effect<void> }
>()("@vitask/coach/Events") {}
