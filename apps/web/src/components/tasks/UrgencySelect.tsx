import { type TaskTiming, Urgency } from "@vitask/protocol";

import { fmtDay, fullDay } from "../../lib/format.ts";
import { cx } from "../ui.tsx";

export const URGENCY: Record<Urgency, string> = { now: "Now", soon: "Soon", someday: "Someday" };

/** The day a task names, and in which part of the list it is: the coach decides, unless the user does. */
export function UrgencySelect({
  value,
  timing,
  today,
  label,
  onChange,
}: {
  value: Urgency | null;
  timing: TaskTiming | undefined;
  today: string;
  label: string;
  onChange: (urgency: Urgency | null) => void;
}) {
  const dueOn = timing?.dueOn;
  return (
    <>
      <select
        aria-label={`When to do ${label}`}
        className={cx(
          "font-vitask-mono hover:border-vitask-border-bright border-vitask-border h-6 w-16 shrink-0 cursor-pointer appearance-none rounded border bg-transparent px-1.5 text-center text-[11px] transition",
          value === null
            ? "text-vitask-text-tertiary border-dashed opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus:opacity-100 max-sm:opacity-100"
            : "text-vitask-text-secondary",
        )}
        onChange={(event) =>
          onChange(Urgency.literals.find((urgency) => urgency === event.target.value) ?? null)
        }
        title="When to do it"
        value={value ?? ""}
      >
        <option value="">{value === null ? "when" : "let the coach decide"}</option>
        {Urgency.literals.map((urgency) => (
          <option key={urgency} value={urgency}>
            {URGENCY[urgency].toLowerCase()}
          </option>
        ))}
      </select>
      {dueOn ? (
        <time
          className={cx(
            "font-vitask-mono shrink-0 text-[11px]",
            dueOn <= today ? "text-vitask-coral" : "text-vitask-text-secondary",
          )}
          dateTime={dueOn}
          title={fullDay(dueOn)}
        >
          {fmtDay(dueOn, today)}
        </time>
      ) : null}
    </>
  );
}
