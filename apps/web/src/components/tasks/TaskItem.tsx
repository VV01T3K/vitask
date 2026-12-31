import type { Hype, Task, TaskTiming } from "@vitask/protocol";
import { ListPlus, Loader2, NotebookText, RotateCcw, Sparkles, X } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { toast } from "sonner";

import { useParticleBurst } from "../../hooks/useParticleBurst.ts";
import { describeError } from "../../lib/errors.ts";
import { fmtMinutes, relTime } from "../../lib/format.ts";
import { useActions } from "../../state/client.tsx";
import { cx } from "../ui.tsx";
import { AddTaskInput } from "./AddTaskInput.tsx";
import { EstimateSelect } from "./EstimateSelect.tsx";
import { UrgencySelect } from "./UrgencySelect.tsx";

const deleteClass =
  "text-vitask-text-secondary hover:text-vitask-coral hover:bg-vitask-coral/10 hover:border-vitask-coral/30 inline-flex size-7 shrink-0 items-center justify-center rounded border border-transparent opacity-55 transition group-focus-within:opacity-100 group-hover:opacity-100 focus:opacity-100";

type TaskItemProps = {
  task: Task;
  steps: Task[];
  hype: Hype | undefined;
  /** The minutes the coach suggests for a task. */
  suggested: (id: string) => number | undefined;
  /** When the coach thinks the task should be done. */
  timing: TaskTiming | undefined;
  today: string;
  /** Tasks that are finished and play their check before they move. */
  finishing: ReadonlySet<string>;
  onComplete: (id: string) => void;
  now: number;
};

export function TaskItem({
  task,
  steps,
  hype,
  suggested,
  timing,
  today,
  finishing,
  onComplete,
  now,
}: TaskItemProps) {
  const [addingStep, setAddingStep] = useState(false);
  const notes = useNotes(task);
  const actions = useActions();
  const doneSteps = steps.filter((step) => step.status === "done").length;
  const stepMinutes = steps.reduce(
    (sum, step) => sum + (step.status === "open" ? (step.estimateMinutes ?? 0) : 0),
    0,
  );

  return (
    <li className="flex flex-col">
      {task.status === "done" ? (
        <DoneRow hype={hype} notesButton={notes.button} now={now} task={task} />
      ) : (
        <div className="group hover:bg-vitask-elevated focus-within:bg-vitask-elevated relative flex min-h-11 items-center gap-3 rounded px-3 transition-colors max-sm:flex-wrap max-sm:gap-y-1 max-sm:py-2">
          <CompleteButton
            finishing={finishing.has(task.id)}
            label={task.title}
            onComplete={() => onComplete(task.id)}
          />
          <span className="text-vitask-text-primary min-w-0 flex-1 py-1 text-sm break-words">
            {task.title}
          </span>
          {timing?.stuck && steps.length === 0 ? <BreakDown task={task} /> : null}
          <div className="flex shrink-0 items-center gap-3 max-sm:w-full max-sm:justify-end max-sm:gap-1.5">
            {notes.button}
            {steps.length > 0 ? (
              <span
                className="font-vitask-mono text-vitask-text-tertiary shrink-0 text-[11px] tabular-nums"
                title="steps done"
              >
                {doneSteps}/{steps.length}
                {stepMinutes > 0 ? ` · ${fmtMinutes(stepMinutes)}` : ""}
              </span>
            ) : null}
            <UrgencySelect
              label={task.title}
              onChange={(urgency) => void actions.setUrgency(task.id, urgency)}
              timing={timing}
              today={today}
              value={task.urgency}
            />
            <EstimateSelect
              label={task.title}
              onChange={(minutes) => void actions.setEstimate(task.id, minutes)}
              suggested={suggested(task.id)}
              value={task.estimateMinutes}
            />
            <button
              aria-expanded={addingStep}
              aria-label={`Add a step to ${task.title}`}
              className="text-vitask-text-secondary hover:text-vitask-accent hover:bg-vitask-accent/10 hover:border-vitask-accent/30 inline-flex size-7 shrink-0 items-center justify-center rounded border border-transparent opacity-55 transition group-focus-within:opacity-100 group-hover:opacity-100 focus:opacity-100"
              onClick={() => setAddingStep((open) => !open)}
              title="Add a step"
              type="button"
            >
              <ListPlus aria-hidden="true" size={15} />
            </button>
            <button
              aria-label={`Delete ${task.title}`}
              className={deleteClass}
              onClick={() => void actions.deleteTask(task.id)}
              type="button"
            >
              <X aria-hidden="true" size={16} />
            </button>
          </div>
        </div>
      )}
      {notes.text}

      {steps.length > 0 || addingStep ? (
        <ul
          aria-label={`Steps of ${task.title}`}
          className="border-vitask-border mb-1 ml-[21px] flex flex-col border-l pl-3"
        >
          {steps.map((step) => (
            <StepRow
              finishing={finishing.has(step.id)}
              key={step.id}
              onComplete={() => onComplete(step.id)}
              step={step}
              suggested={suggested(step.id)}
            />
          ))}
          {addingStep ? (
            <li className="py-1 pr-3">
              <AddTaskInput
                autoFocus
                compact
                label={`New step for ${task.title}`}
                onAdd={(id, title) => actions.addTask({ id, title, parentId: task.id })}
                placeholder="Next small step..."
              />
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}

/** Offered for a task that is too big or vague to just start. */
function BreakDown({ task: { id, title } }: { task: Task }) {
  const actions = useActions();
  const [working, setWorking] = useState(false);

  async function breakDown() {
    setWorking(true);
    const error = await actions.breakDown(id);
    setWorking(false);
    if (error) toast.error(describeError(error));
  }

  return (
    <button
      aria-label={`Suggest first steps for ${title}`}
      className="border-vitask-teal/40 text-vitask-teal hover:border-vitask-teal hover:bg-vitask-teal/10 inline-flex h-6 shrink-0 items-center gap-1 rounded border border-dashed px-1.5 text-[11px] transition"
      disabled={working}
      onClick={() => void breakDown()}
      title="The coach suggests a few small steps to begin with"
      type="button"
    >
      {working ? (
        <Loader2 aria-hidden="true" className="animate-spin" size={10} />
      ) : (
        <Sparkles aria-hidden="true" size={10} strokeWidth={2.25} />
      )}
      first steps
    </button>
  );
}

/** The notes on a task, which mostly the user's agents write: a button for its row, and the text to put below that. */
function useNotes({ title, notes, parentId }: Task) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (notes.trim() === "") return { button: null, text: null };
  return {
    button: (
      <button
        aria-controls={open ? id : undefined}
        aria-expanded={open}
        aria-label={`Notes on ${title}`}
        className={cx(
          "hover:text-vitask-accent hover:bg-vitask-accent/10 hover:border-vitask-accent/30 inline-flex size-7 shrink-0 items-center justify-center rounded border border-transparent transition",
          open ? "text-vitask-accent" : "text-vitask-text-secondary",
        )}
        onClick={() => setOpen((shown) => !shown)}
        title={open ? "Hide the notes" : "Show the notes"}
        type="button"
      >
        <NotebookText aria-hidden="true" size={14} />
      </button>
    ),
    text: open ? (
      <p
        className={cx(
          "border-vitask-border-bright text-vitask-text-secondary mr-3 mb-2 border-l-2 pl-3 text-xs leading-relaxed break-words whitespace-pre-wrap",
          parentId === null ? "ml-[42px]" : "ml-[28px]",
        )}
        id={id}
      >
        {notes}
      </p>
    ) : null,
  };
}

function CompleteButton({
  label,
  finishing,
  onComplete,
  small,
}: {
  label: string;
  finishing: boolean;
  onComplete: () => void;
  small?: boolean;
}) {
  const { particles, burst } = useParticleBurst();

  function handle() {
    if (finishing) return;
    burst();
    onComplete();
  }

  return (
    <button
      aria-label={`Mark ${label} complete`}
      className={cx(
        "relative flex shrink-0 items-center justify-center rounded-full border-[1.5px] transition-colors",
        small ? "size-[14px]" : "size-[18px]",
        finishing
          ? "border-vitask-green bg-vitask-green animate-vitask-bounce"
          : "border-vitask-text-tertiary group-hover:border-vitask-text-secondary bg-transparent",
      )}
      onClick={handle}
      type="button"
    >
      {finishing ? (
        <span className="text-vitask-bg text-[10px] leading-none font-bold">✓</span>
      ) : (
        <span className="bg-vitask-text-tertiary block size-2 rounded-full opacity-0 transition-opacity group-hover:opacity-100" />
      )}
      {particles.map((p) => (
        <span
          className="vitask-particle bg-vitask-green pointer-events-none absolute top-1/2 left-1/2 size-1 rounded-full"
          key={p.id}
          style={{ "--dx": `${p.dx}px`, "--dy": `${p.dy}px` } as React.CSSProperties}
        />
      ))}
    </button>
  );
}

function ReopenButton({
  label,
  onReopen,
  small,
}: {
  label: string;
  onReopen: () => void;
  small?: boolean;
}) {
  return (
    <button
      aria-label={`Mark ${label} not done`}
      className={cx(
        "border-vitask-green hover:border-vitask-coral relative flex shrink-0 items-center justify-center rounded-full border-[1.5px] bg-transparent transition-colors [&:hover_.dot]:hidden [&:hover_.revert]:flex",
        small ? "size-[14px]" : "size-[18px]",
      )}
      onClick={onReopen}
      title="Mark not done"
      type="button"
    >
      <span className="dot bg-vitask-green ring-vitask-green/25 absolute inset-[3px] rounded-full ring-2" />
      <RotateCcw
        aria-hidden="true"
        className="revert text-vitask-coral hidden"
        size={small ? 8 : 10}
        strokeWidth={2.5}
      />
    </button>
  );
}

function DoneRow({
  task,
  hype,
  now,
  notesButton,
}: {
  task: Task;
  hype: Hype | undefined;
  now: number;
  notesButton: ReactNode;
}) {
  const actions = useActions();
  const [showHype, setShowHype] = useState(false);
  return (
    <div className="group relative flex h-11 items-center gap-3 rounded px-3 opacity-60 transition-opacity focus-within:opacity-100 hover:opacity-100">
      <ReopenButton label={task.title} onReopen={() => void actions.reopenTask(task.id)} />
      <span className="text-vitask-text-secondary min-w-0 flex-1 truncate text-[13px] line-through">
        {task.title}
      </span>
      {notesButton}
      {task.completedAt ? (
        <span className="text-vitask-text-tertiary shrink-0 text-xs">
          {relTime(task.completedAt, now)}
        </span>
      ) : null}
      {hype?.message ? (
        <div className="relative">
          <button
            aria-label="Show the coach's note"
            className="text-vitask-text-secondary hover:text-vitask-teal hover:bg-vitask-teal/10 hover:border-vitask-teal/30 inline-flex size-7 items-center justify-center rounded border border-transparent opacity-55 transition hover:opacity-100 focus:opacity-100"
            onBlur={() => setShowHype(false)}
            onFocus={() => setShowHype(true)}
            onMouseEnter={() => setShowHype(true)}
            onMouseLeave={() => setShowHype(false)}
            type="button"
          >
            <Sparkles aria-hidden="true" size={12} strokeWidth={2.25} />
          </button>
          {showHype ? (
            <span
              className="bg-vitask-elevated border-vitask-border-bright text-vitask-teal pointer-events-none absolute right-0 bottom-[calc(100%+6px)] z-10 w-60 rounded border p-2.5 text-xs leading-relaxed font-normal whitespace-normal italic shadow-[0_20px_60px_rgba(0,0,0,0.5)]"
              role="tooltip"
            >
              "{hype.message}"
            </span>
          ) : null}
        </div>
      ) : null}
      <button
        aria-label={`Delete ${task.title}`}
        className={deleteClass}
        onClick={() => void actions.deleteTask(task.id)}
        type="button"
      >
        <X aria-hidden="true" size={16} />
      </button>
    </div>
  );
}

function StepRow({
  step,
  suggested,
  finishing,
  onComplete,
}: {
  step: Task;
  suggested: number | undefined;
  finishing: boolean;
  onComplete: () => void;
}) {
  const actions = useActions();
  const notes = useNotes(step);
  const done = step.status === "done";
  return (
    <li className="flex flex-col">
      <div className="group flex min-h-8 items-center gap-2.5 rounded pr-1 pl-1">
        {done ? (
          <ReopenButton
            label={step.title}
            onReopen={() => void actions.reopenTask(step.id)}
            small
          />
        ) : (
          <CompleteButton finishing={finishing} label={step.title} onComplete={onComplete} small />
        )}
        <span
          className={cx(
            "min-w-0 flex-1 truncate text-[13px]",
            done ? "text-vitask-text-tertiary line-through" : "text-vitask-text-secondary",
          )}
        >
          {step.title}
        </span>
        {notes.button}
        {!done ? (
          <EstimateSelect
            label={step.title}
            onChange={(minutes) => void actions.setEstimate(step.id, minutes)}
            suggested={suggested}
            value={step.estimateMinutes}
          />
        ) : null}
        <button
          aria-label={`Delete step ${step.title}`}
          className={deleteClass}
          onClick={() => void actions.deleteTask(step.id)}
          type="button"
        >
          <X aria-hidden="true" size={14} />
        </button>
      </div>
      {notes.text}
    </li>
  );
}
