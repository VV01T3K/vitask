import { dayOf } from "@vitask/protocol";
import { Sparkles } from "lucide-react";
import { useMemo, useState } from "react";

import { useServerNow } from "../../hooks/useServerNow.ts";
import { useActions, useAppState } from "../../state/client.tsx";
import type { State } from "../../state/types.ts";
import { byUrgency, fittingTasks, type TaskTree, taskTree, viewTasks } from "../../state/view.ts";
import { SectionLabel } from "../ui.tsx";
import { AddTaskInput } from "./AddTaskInput.tsx";
import { FreeTime } from "./FreeTime.tsx";
import { NotesInput } from "./NotesInput.tsx";
import { TaskItem } from "./TaskItem.tsx";
import { URGENCY } from "./UrgencySelect.tsx";

const selectOps = (state: State) => state.ops;
const selectServer = (state: State) => state.server;

/** Lets the check and burst play before a finished task moves to "completed". */
const FINISH_MS = 350;

export function TasksPanel() {
  const actions = useActions();
  const ops = useAppState(selectOps);
  const server = useAppState(selectServer);
  const now = useServerNow(30_000);
  const state = useMemo(() => ({ ops, server }), [ops, server]);
  /** Finished, but still shown in their place. */
  const [finishing, setFinishing] = useState<ReadonlySet<string>>(new Set());
  const { open, done } = useMemo(
    () =>
      taskTree(
        viewTasks(state).map((task) =>
          finishing.has(task.id) ? { ...task, status: "open" } : task,
        ),
      ),
    [state, finishing],
  );
  const timings = useMemo(
    () => new Map(server?.timings.map((timing) => [timing.taskId, timing])),
    [server?.timings],
  );
  const today = dayOf(now);
  const parts = byUrgency(open, timings, today);
  /** The notes to make tasks of, while that is open. */
  const [notes, setNotes] = useState<string | null>(null);
  const hypes = server?.hypes ?? [];
  const suggested = (id: string) => server?.sizes.find((size) => size.taskId === id)?.minutes;
  const complete = (id: string) => {
    void actions.completeTask(id);
    setFinishing((ids) => new Set(ids).add(id));
    window.setTimeout(
      () => setFinishing((ids) => new Set([...ids].filter((other) => other !== id))),
      FINISH_MS,
    );
  };

  const item = ({ task, steps }: TaskTree) => (
    <TaskItem
      finishing={finishing}
      hype={task.status === "done" ? hypes.find((hype) => hype.taskId === task.id) : undefined}
      key={task.id}
      now={now}
      onComplete={complete}
      steps={steps}
      suggested={suggested}
      task={task}
      timing={timings.get(task.id)}
      today={today}
    />
  );

  return (
    <section aria-labelledby="tasks-heading" className="flex min-w-0 flex-col gap-3">
      <div className="mb-1 flex items-center justify-between">
        <SectionLabel id="tasks-heading">in flight</SectionLabel>
        {open.length > 0 ? (
          <span className="font-vitask-mono text-vitask-text-tertiary text-[11px]">
            {open.length} open
          </span>
        ) : null}
      </div>

      {notes === null ? (
        <>
          <AddTaskInput
            autoFocus
            label="Add task"
            onAdd={(id, title) => actions.addTask({ id, title })}
            onPasteLines={setNotes}
            placeholder="What are you working on..."
          />
          {open.length > 1 ? (
            <FreeTime
              fitting={(minutes) =>
                fittingTasks(
                  parts,
                  (task) => task.estimateMinutes ?? suggested(task.id),
                  minutes,
                ).filter(({ task }) => !finishing.has(task.id))
              }
            />
          ) : null}
          <button
            className="text-vitask-text-secondary hover:text-vitask-accent inline-flex items-center gap-1.5 self-start px-1 text-xs transition"
            onClick={() => setNotes("")}
            type="button"
          >
            <Sparkles aria-hidden="true" size={12} />
            Make tasks from notes
          </button>
        </>
      ) : (
        <NotesInput initial={notes} onClose={() => setNotes(null)} />
      )}

      <ul className="flex flex-col gap-0.5">
        {open.length === 0 && done.length === 0 ? (
          <li className="font-vitask-mono text-vitask-text-tertiary px-3 py-8 text-center text-[13px]">
            // no tasks. type something above.
          </li>
        ) : null}
        {/* One flat list, so that a task that moves to another part keeps what is open in it. */}
        {parts.flatMap(({ urgency, trees }) => [
          // Without anything urgent or far off there is nothing to tell apart.
          parts.length === 1 && urgency === "soon" ? null : (
            <PartHeading key={urgency}>{URGENCY[urgency]}</PartHeading>
          ),
          ...trees.map(item),
        ])}
        {done.length > 0 ? <PartHeading key="done">Completed</PartHeading> : null}
        {done.map(item)}
      </ul>
    </section>
  );
}

function PartHeading({ children }: { children: string }) {
  return (
    <li className="mt-4 mb-1.5 flex items-center gap-3 px-3">
      <div className="bg-vitask-border h-px flex-1" />
      <h3 className="text-vitask-text-tertiary text-[10px] tracking-[0.12em] uppercase">
        {children}
      </h3>
      <div className="bg-vitask-border h-px flex-1" />
    </li>
  );
}
