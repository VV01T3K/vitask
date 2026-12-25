import type { ServerEvent } from "@vitask/protocol";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/**
 * The one durable timer of a workspace: a Durable Object's alarm. Setting it replaces the previous time; `null` clears
 * it. When it goes off, the host runs `Coach.wake`, and again if that fails.
 */
export class Alarm extends Context.Service<
  Alarm,
  { readonly set: (at: number | null) => Effect.Effect<void> }
>()("@vitask/coach/Alarm") {}

/** Pushes a change to every connected client. */
export class Events extends Context.Service<
  Events,
  { readonly publish: (event: ServerEvent) => Effect.Effect<void> }
>()("@vitask/coach/Events") {}
