import { useMemo, useState } from "react";

import { useServerNow } from "../../hooks/useServerNow.ts";
import { useActions, useAppState } from "../../state/client.tsx";
import type { State } from "../../state/types.ts";
import { isPendingOp, taskTree, viewTasks } from "../../state/view.ts";
import { SectionLabel } from "../ui.tsx";
import { AddTaskInput } from "./AddTaskInput.tsx";
import { TaskItem } from "./TaskItem.tsx";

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
  const hypes = server?.hypes ?? [];
  const suggested = (id: string) => server?.sizes.find((size) => size.taskId === id)?.minutes;
  const pending = (id: string) => isPendingOp(state, id);
  const complete = (id: string) => {
    void actions.completeTask(id);
    setFinishing((ids) => new Set(ids).add(id));
    window.setTimeout(
      () => setFinishing((ids) => new Set([...ids].filter((other) => other !== id))),
      FINISH_MS,
    );
  };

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

      <AddTaskInput
        autoFocus
        label="Add task"
        onAdd={(title) => actions.addTask({ title })}
        placeholder="What are you working on..."
      />

      <ul className="flex flex-col gap-0.5">
        {open.length === 0 && done.length === 0 ? (
          <li className="font-vitask-mono text-vitask-text-tertiary px-3 py-8 text-center text-[13px]">
            // no tasks. type something above.
          </li>
        ) : null}
        {open.map(({ task, steps }) => (
          <TaskItem
            finishing={finishing}
            hype={undefined}
            key={task.id}
            now={now}
            onComplete={complete}
            pending={pending}
            steps={steps}
            suggested={suggested}
            task={task}
          />
        ))}
        {done.length > 0 ? (
          <li aria-hidden="true">
            <div className="mt-4 mb-1.5 flex items-center gap-3 px-3">
              <div className="bg-vitask-border h-px flex-1" />
              <span className="text-vitask-text-tertiary text-[10px] tracking-[0.12em] uppercase">
                completed
              </span>
              <div className="bg-vitask-border h-px flex-1" />
            </div>
          </li>
        ) : null}
        {done.map(({ task, steps }) => (
          <TaskItem
            finishing={finishing}
            hype={hypes.find((hype) => hype.taskId === task.id)}
            key={task.id}
            now={now}
            onComplete={complete}
            pending={pending}
            steps={steps}
            suggested={suggested}
            task={task}
          />
        ))}
      </ul>
    </section>
  );
}
