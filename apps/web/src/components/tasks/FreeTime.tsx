import type { Task } from "@vitask/protocol";
import { Clock, X } from "lucide-react";
import { useState } from "react";

import { fmtMinutes } from "../../lib/format.ts";
import { cx } from "../ui.tsx";

const TIMES = [5, 15, 30, 60];

/** "I have 15 minutes": points to the task that fits best, and to the next best on request. */
export function FreeTime({
  fitting,
}: {
  /** What takes at most that many minutes, best first. */
  fitting: (minutes: number) => { task: Task; partOf: Task | undefined; minutes: number }[];
}) {
  const [free, setFree] = useState<number | null>(null);
  /** The tasks the user did not want just now. */
  const [passed, setPassed] = useState<readonly string[]>([]);
  const all = free === null ? [] : fitting(free);
  const left = all.filter(({ task }) => !passed.includes(task.id));
  const pick = left[0];

  function choose(minutes: number | null) {
    setFree(minutes);
    setPassed([]);
  }

  return (
    <div className="flex flex-col gap-2">
      <div
        aria-label="Time you have"
        className="text-vitask-text-secondary flex items-center gap-1.5 px-1 text-xs"
        role="group"
      >
        <Clock aria-hidden="true" size={12} />
        <span className="mr-0.5">I have</span>
        {TIMES.map((minutes) => (
          <button
            aria-pressed={free === minutes}
            className={cx(
              "font-vitask-mono h-6 rounded border px-1.5 text-[11px] tabular-nums transition",
              free === minutes
                ? "border-vitask-accent bg-vitask-accent/15 text-vitask-accent"
                : "border-vitask-border hover:border-vitask-border-bright",
            )}
            key={minutes}
            onClick={() => choose(free === minutes ? null : minutes)}
            type="button"
          >
            {fmtMinutes(minutes)}
          </button>
        ))}
      </div>
      {free === null ? null : (
        <div className="border-vitask-accent/40 bg-vitask-accent/5 flex items-center gap-3 rounded-md border px-3 py-2">
          <p className="text-vitask-text-primary min-w-0 flex-1 text-sm break-words" role="status">
            {pick ? (
              <>
                {pick.task.title}
                <span className="text-vitask-text-secondary">
                  {pick.partOf ? ` · ${pick.partOf.title}` : ""} · {fmtMinutes(pick.minutes)}
                </span>
              </>
            ) : all.length > 0 ? (
              "That was everything that fits."
            ) : (
              `No open task is known to fit in ${fmtMinutes(free)}.`
            )}
          </p>
          {all.length > 1 ? (
            <button
              className="text-vitask-accent shrink-0 text-xs underline-offset-2 hover:underline"
              onClick={() => setPassed(pick ? [...passed, pick.task.id] : [])}
              type="button"
            >
              {pick ? "Something else" : "Start over"}
            </button>
          ) : null}
          <button
            aria-label="Close"
            className="text-vitask-text-secondary hover:text-vitask-text-primary shrink-0"
            onClick={() => choose(null)}
            type="button"
          >
            <X aria-hidden="true" size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
