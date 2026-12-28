import { Sparkles } from "lucide-react";

import { fmtMinutes } from "../../lib/format.ts";
import { cx } from "../ui.tsx";

const PRESETS = [5, 10, 15, 25, 30, 45, 60, 90, 120];

/** The estimate badge; a native select so it works with the keyboard and screen readers as is. */
export function EstimateSelect({
  value,
  suggested,
  label,
  disabled,
  onChange,
}: {
  value: number | null;
  /** The coach's guess, offered while there is no estimate. */
  suggested?: number | undefined;
  label: string;
  disabled?: boolean;
  onChange: (minutes: number | null) => void;
}) {
  const options =
    value !== null && !PRESETS.includes(value)
      ? [...PRESETS, value].sort((a, b) => a - b)
      : PRESETS;
  return (
    <>
      {value === null && suggested !== undefined ? (
        <button
          aria-label={`Estimate ${label} at ${fmtMinutes(suggested)}, as the coach suggests`}
          className="font-vitask-mono border-vitask-teal/40 text-vitask-teal hover:border-vitask-teal hover:bg-vitask-teal/10 inline-flex h-6 shrink-0 items-center gap-1 rounded border border-dashed px-1.5 text-[11px] tabular-nums transition"
          disabled={disabled}
          onClick={() => onChange(suggested)}
          title="The coach's guess: click to use it"
          type="button"
        >
          <Sparkles aria-hidden="true" size={10} strokeWidth={2.25} />
          {fmtMinutes(suggested)}?
        </button>
      ) : null}
      <select
        aria-label={`Estimate for ${label}`}
        className={cx(
          "font-vitask-mono hover:border-vitask-border-bright h-6 shrink-0 cursor-pointer appearance-none rounded border bg-transparent px-1.5 text-center text-[11px] tabular-nums transition",
          value === null
            ? "border-vitask-border text-vitask-text-tertiary w-9 border-dashed opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus:opacity-100 max-sm:opacity-100"
            : "border-vitask-border text-vitask-text-secondary w-12",
        )}
        disabled={disabled}
        onChange={(event) =>
          onChange(event.target.value === "" ? null : Number(event.target.value))
        }
        title="Estimate"
        value={value ?? ""}
      >
        <option value="">{value === null ? "est" : "none"}</option>
        {options.map((minutes) => (
          <option key={minutes} value={minutes}>
            {fmtMinutes(minutes)}
          </option>
        ))}
      </select>
    </>
  );
}
