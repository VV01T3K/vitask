import {
  type CareTimer,
  type Nudge,
  type Task,
  type TaskTiming,
  Urgency,
  urgencyOf,
} from "@vitask/protocol";

import type { Op, State } from "./types.ts";

/** The parts of the state the views read. */
export type ViewSource = Pick<State, "server" | "ops">;

/** Tasks as the user should see them: the server's, with unconfirmed actions applied in order. */
export function viewTasks(state: ViewSource): readonly Task[] {
  let tasks: readonly Task[] = state.server?.tasks ?? [];
  for (const op of state.ops) {
    switch (op.kind) {
      case "task.create":
        // The live update can land before the HTTP answer; the server's copy is the same task.
        if (!tasks.some((task) => task.id === op.task.id)) tasks = [...tasks, op.task];
        break;
      case "task.patch":
        tasks = tasks.map((task) => (task.id === op.taskId ? { ...task, ...op.patch } : task));
        break;
      case "task.delete":
        tasks = tasks.filter((task) => task.id !== op.taskId && task.parentId !== op.taskId);
        break;
    }
  }
  return tasks;
}

export function viewTimers(state: ViewSource): readonly CareTimer[] {
  let timers: readonly CareTimer[] = state.server?.timers ?? [];
  for (const op of state.ops) {
    if (op.kind === "timer.patch")
      timers = timers.map((timer) => (timer.id === op.timerId ? { ...timer, ...op.patch } : timer));
    else if (op.kind === "timer.delete") timers = timers.filter((timer) => timer.id !== op.timerId);
  }
  return timers;
}

/** The nudges that wait for the user, by timer id: the latest one of each timer that is on in the running session. */
export function waitingNudges(state: ViewSource): ReadonlyMap<string, Nudge> {
  const waiting = new Map<string, Nudge>();
  const { session, nudges } = state.server ?? {};
  if (session?.status !== "active" || !nudges) return waiting;
  const on = new Set(viewTimers(state).flatMap((timer) => (timer.enabled ? [timer.id] : [])));
  for (const nudge of nudges)
    if (on.has(nudge.timerId) && nudge.firedAt >= (waiting.get(nudge.timerId)?.firedAt ?? 0))
      waiting.set(nudge.timerId, nudge);
  for (const [timerId, nudge] of waiting)
    if (
      nudge.dismissedAt !== null ||
      state.ops.some((op) => op.kind === "nudge.dismiss" && op.nudge.id === nudge.id)
    )
      waiting.delete(timerId);
  return waiting;
}

/** The task the coach suggests to start the running session with, until it is done. */
export function suggestedNext(state: ViewSource): Task | undefined {
  const { session, next } = state.server ?? {};
  if (session?.status !== "active" || next?.sessionId !== session.id) return undefined;
  return viewTasks(state).find((task) => task.id === next.taskId && task.status === "open");
}

/** The id of the task, timer or nudge that an action is about. */
export function opTarget(op: Op): string {
  if (op.kind === "task.create") return op.task.id;
  if (op.kind === "nudge.dismiss") return op.nudge.id;
  return "taskId" in op ? op.taskId : op.timerId;
}

export type TaskTree = { task: Task; steps: Task[] };

const byOrder = (a: Task, b: Task) => a.order - b.order || a.createdAt - b.createdAt;

/** Top-level tasks with their steps; open ones by order, done ones newest first. */
export function taskTree(tasks: readonly Task[]): { open: TaskTree[]; done: TaskTree[] } {
  const steps = new Map<string, Task[]>();
  for (const task of tasks) {
    if (task.parentId === null) continue;
    steps.set(task.parentId, [...(steps.get(task.parentId) ?? []), task]);
  }
  const roots = tasks.filter((task) => task.parentId === null);
  const tree = (task: Task): TaskTree => ({
    task,
    steps: (steps.get(task.id) ?? []).sort(byOrder),
  });
  return {
    open: roots
      .filter((task) => task.status === "open")
      .sort(byOrder)
      .map(tree),
    done: roots
      .filter((task) => task.status === "done")
      .sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))
      .map(tree),
  };
}

/** Open tasks by when to do them, the most urgent part first and in it what is due first; empty parts are left out. */
export function byUrgency(
  open: readonly TaskTree[],
  timings: ReadonlyMap<string, TaskTiming>,
  today: string,
): { urgency: Urgency; trees: TaskTree[] }[] {
  const partOf = ({ task }: TaskTree) => urgencyOf(task, timings.get(task.id), today);
  const dueOn = ({ task }: TaskTree) => timings.get(task.id)?.dueOn ?? "9999";
  return Urgency.literals
    .map((urgency) => ({
      urgency,
      trees: open
        .filter((tree) => partOf(tree) === urgency)
        .sort((a, b) => (dueOn(a) < dueOn(b) ? -1 : Number(dueOn(a) > dueOn(b)))),
    }))
    .filter(({ trees }) => trees.length > 0);
}

/**
 * What can be done in that time, best first: the most urgent part of the list first, and in it what uses the time best.
 * A task with steps stands for its next open one. What nobody gave or guessed a size for is left out.
 */
export function fittingTasks(
  parts: readonly { readonly trees: readonly TaskTree[] }[],
  minutesOf: (task: Task) => number | undefined,
  free: number,
): { task: Task; partOf: Task | undefined; minutes: number }[] {
  return parts.flatMap(({ trees }) =>
    trees
      .flatMap(({ task, steps }) => {
        const step = steps.find(({ status }) => status === "open");
        const minutes = minutesOf(step ?? task);
        return minutes !== undefined && minutes <= free
          ? [{ task: step ?? task, partOf: step && task, minutes }]
          : [];
      })
      .sort((a, b) => b.minutes - a.minutes),
  );
}
