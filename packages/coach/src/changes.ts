import { AgentChange, CareTimer, ChangeRisk, COACH_NAME, Task } from "@vitask/protocol";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";

/**
 * The user's own agent on whose behalf the current work runs, or null when it is the user (or the coach's alarm). What
 * an agent changes goes into its log, so that the user can see it and undo it.
 */
export const Agent = Context.Reference<{ readonly name: string } | null>("@vitask/coach/Agent", {
  defaultValue: () => null,
});

/** The coach itself, when it adds things for the user: that can be undone the same way. */
export const COACH_AGENT = { name: COACH_NAME };

/** A row before and after a change; null where it did not exist. */
export type Image<A> = { readonly before: A | null; readonly after: A | null };
const Images = <S extends Schema.Constraint>(row: S) =>
  Schema.Array(Schema.Struct({ before: Schema.NullOr(row), after: Schema.NullOr(row) }));

/** A change as the workspace keeps it: with everything needed to undo it. */
export const StoredChange = Schema.Struct({
  id: AgentChange.fields.id,
  at: AgentChange.fields.at,
  agentName: AgentChange.fields.agentName,
  action: AgentChange.fields.action,
  title: AgentChange.fields.title,
  tasks: Images(Task),
  timers: Images(CareTimer),
  undoneAt: AgentChange.fields.undoneAt,
  /** "unchecked" until the coach has looked at it. */
  risk: Schema.NullOr(Schema.Literals(["unchecked", ...ChangeRisk.literals])),
});
export type StoredChange = typeof StoredChange.Type;

/** What the workspace sets by itself; an undo neither compares nor restores these. */
const BOOKKEEPING = new Set(["createdAt", "updatedAt", "completedAt", "nextFireAt"]);

/** The fields in which two versions of a row differ, as far as someone chose them. */
export function changedFields<A extends object>(before: A, after: A): (keyof A & string)[] {
  return (Object.keys(after) as (keyof A & string)[]).filter(
    (field) => !BOOKKEEPING.has(field) && before[field] !== after[field],
  );
}

/** The change as clients see it. */
export function toAgentChange(change: StoredChange): AgentChange {
  const images: readonly Image<object>[] = [...change.tasks, ...change.timers];
  return {
    id: change.id,
    at: change.at,
    agentName: change.agentName,
    action: change.action,
    title: change.title,
    fields: images.flatMap(({ before, after }) =>
      before && after ? changedFields(before, after) : [],
    ),
    undoable: change.undoneAt === null && images.length > 0,
    risk: change.risk === "unchecked" ? null : change.risk,
    undoneAt: change.undoneAt,
  };
}
