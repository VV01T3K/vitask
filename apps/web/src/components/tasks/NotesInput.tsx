import { LIMITS } from "@vitask/protocol";
import { Loader2 } from "lucide-react";
import { useId, useRef, useState } from "react";

import { describeError } from "../../lib/errors.ts";
import { useActions } from "../../state/client.tsx";
import { buttonClass, ErrorText } from "../ui.tsx";

/** Loose notes that the coach turns into tasks. The text stays until that worked. */
export function NotesInput({ initial, onClose }: { initial: string; onClose: () => void }) {
  const actions = useActions();
  const [text, setText] = useState(initial);
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** The same for the same text, so that trying again after a lost answer adds nothing twice. */
  const id = useRef(newId());
  const labelId = useId();

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setWorking(true);
    setProblem(null);
    const result = await actions.splitNotes(id.current, text);
    setWorking(false);
    if ("error" in result) setProblem(describeError(result.error));
    else if (result.added > 0) onClose();
    else {
      id.current = newId();
      setProblem("The coach found nothing to do in this.");
    }
  }

  return (
    <form
      className="bg-vitask-surface border-vitask-border focus-within:border-vitask-accent flex flex-col gap-2 rounded-md border p-3 transition-colors"
      onKeyDown={(event) => event.key === "Escape" && !working && onClose()}
      onSubmit={(event) => void submit(event)}
    >
      <label className="text-vitask-text-secondary text-xs" htmlFor={labelId}>
        Paste or type anything: the coach makes tasks of it
      </label>
      <textarea
        autoFocus
        className="text-vitask-text-primary placeholder:text-vitask-text-tertiary min-h-32 resize-y border-none bg-transparent text-sm leading-relaxed outline-none focus-visible:outline-none"
        id={labelId}
        maxLength={LIMITS.dumpText}
        onChange={(event) => {
          id.current = newId();
          setText(event.target.value);
        }}
        placeholder="call the plumber, mum's birthday on saturday, report for Ania due thursday..."
        readOnly={working}
        value={text}
      />
      {problem ? <ErrorText>{problem}</ErrorText> : null}
      <div className="flex justify-end gap-2">
        <button
          className={buttonClass.secondary}
          disabled={working}
          onClick={onClose}
          type="button"
        >
          Cancel
        </button>
        <button
          className={buttonClass.primary}
          disabled={working || text.trim() === ""}
          type="submit"
        >
          {working ? <Loader2 aria-hidden="true" className="animate-spin" size={14} /> : null}
          {working ? "Making tasks..." : "Make tasks"}
        </button>
      </div>
    </form>
  );
}

const newId = () => `dump_${crypto.randomUUID()}`;
