import { Loader2 } from "lucide-react";
import { useId, useRef, useState } from "react";

import { describeError } from "../../lib/errors.ts";
import type { UiError } from "../../state/types.ts";
import { cx } from "../ui.tsx";

/** One-line task (or step) entry; the protocol schema validates it in `onAdd`. */
export function AddTaskInput({
  onAdd,
  placeholder,
  label,
  compact,
  autoFocus,
}: {
  onAdd: (title: string) => Promise<UiError | null>;
  placeholder: string;
  label: string;
  compact?: boolean;
  autoFocus?: boolean;
}) {
  const [title, setTitle] = useState("");
  const [error, setError] = useState<UiError | null>(null);
  /** What could not be saved while the user was already typing the next one. */
  const [unsaved, setUnsaved] = useState<readonly { id: number; text: string }[]>([]);
  const [saving, setSaving] = useState(0);
  const typed = useRef("");
  const nextId = useRef(0);
  const errorId = useId();

  function type(text: string) {
    typed.current = text;
    setTitle(text);
  }

  async function add(text: string) {
    setSaving((count) => count + 1);
    const failure = await onAdd(text);
    setSaving((count) => count - 1);
    if (!failure) return;
    setError(failure);
    if (typed.current === "") type(text);
    else setUnsaved((list) => [...list, { id: nextId.current++, text }]);
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (title.trim() === "") return;
    type(""); // optimistic: the task shows at once, the field is ready for the next one
    void add(title);
  }

  function retry(id: number, text: string) {
    setUnsaved((list) => list.filter((one) => one.id !== id));
    setError(null);
    void add(text);
  }

  return (
    <form className="flex flex-col gap-2" onSubmit={submit}>
      <div className="flex items-center gap-2">
        <div
          className={cx(
            "bg-vitask-surface border-vitask-border focus-within:border-vitask-accent flex flex-1 items-center gap-2.5 rounded-md border px-3.5 transition-colors",
            compact ? "h-8" : "h-11",
          )}
        >
          <input
            aria-describedby={error ? errorId : undefined}
            aria-invalid={error ? true : undefined}
            aria-label={label}
            autoFocus={autoFocus}
            className={cx(
              "placeholder:text-vitask-text-tertiary text-vitask-text-primary flex-1 border-none bg-transparent outline-none focus-visible:outline-none",
              compact ? "text-[13px]" : "text-sm",
            )}
            maxLength={200}
            onChange={(event) => {
              setError(null);
              type(event.target.value);
            }}
            placeholder={placeholder}
            type="text"
            value={title}
          />
        </div>
        <button
          aria-label={label}
          className={cx(
            "bg-vitask-accent/15 border-vitask-accent/40 hover:bg-vitask-accent/25 hover:border-vitask-accent text-vitask-accent inline-flex shrink-0 items-center justify-center rounded-md border leading-none transition-colors select-none disabled:opacity-40",
            compact ? "size-8 text-base" : "size-11 text-lg",
          )}
          disabled={title.trim() === ""}
          type="submit"
        >
          {saving > 0 ? <Loader2 aria-hidden="true" className="animate-spin" size={14} /> : "+"}
        </button>
      </div>
      {error ? (
        <p className="text-vitask-coral px-1 text-[11px]" id={errorId} role="alert">
          {describeError(error)}
        </p>
      ) : null}
      {unsaved.length > 0 ? (
        <ul aria-label="Not saved" className="flex flex-col gap-1">
          {unsaved.map(({ id, text }) => (
            <li className="flex items-center gap-2 px-1 text-xs" key={id}>
              <span className="text-vitask-text-secondary min-w-0 flex-1 truncate">
                Not saved: {text}
              </span>
              <button
                aria-label={`Try again to add ${text}`}
                className="text-vitask-accent underline-offset-2 hover:underline"
                onClick={() => retry(id, text)}
                type="button"
              >
                Try again
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </form>
  );
}
