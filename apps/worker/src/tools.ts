// What a user's own agent can do in their workspace: the tools of the MCP server (mcp.ts), run by the workspace object.
import { Coach } from "@vitask/coach";
import {
  type ApiError,
  type CareTimer,
  CreateTaskBody,
  CreateTimerBody,
  EstimateMinutes,
  HexColor,
  Id,
  LIMITS,
  type Session,
  type Task,
  TaskNotes,
  TaskStatus,
  TimerIcon,
  TimerInstructions,
  TimerInterval,
  TimerPurpose,
  Urgency,
} from "@vitask/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

type Tool<Input extends Schema.ConstraintDecoder<unknown>> = {
  readonly title: string;
  readonly description: string;
  readonly input: Input;
  /** Hints for the agent's app, which may ask the user before a tool that is not read-only or that destroys. */
  readonly readOnly?: boolean;
  readonly destructive?: boolean;
  readonly run: (input: Input["Type"]) => Effect.Effect<unknown, ApiError, Coach>;
};

const tool = <Input extends Schema.ConstraintDecoder<unknown>>(definition: Tool<Input>) =>
  definition;

const optional = Schema.optionalKey;
const nothing = Schema.Record(Schema.String, Schema.Never);

const id = Id.annotate({ description: "From get_workspace" });
const title = CreateTaskBody.fields.title.pipe(
  Schema.annotateEncoded({
    description: `Short and concrete, like a to-do item; at most ${LIMITS.taskTitle} characters`,
  }),
);
const details = {
  notes: optional(TaskNotes.annotate({ description: "Anything worth keeping next to the title" })),
  estimateMinutes: optional(
    Schema.NullOr(EstimateMinutes).annotate({ description: "How long it should take, in minutes" }),
  ),
};
const urgency = optional(
  Schema.NullOr(Urgency).annotate({
    description:
      "Which part of the list it is in. Leave it out, or null, to let the app decide from the text; name days and deadlines in the title",
  }),
);
const label = CreateTimerBody.fields.label.pipe(
  Schema.annotateEncoded({
    description: `The timer's name, like Hydration; at most ${LIMITS.timerLabel} characters`,
  }),
);
const intervalSeconds = TimerInterval.annotate({
  description: "Seconds between two reminders; usually at least 60",
});
const timerDetails = {
  purpose: optional(
    TimerPurpose.annotate({ description: "What to do when it fires, like Drink some water" }),
  ),
  instructions: optional(
    TimerInstructions.annotate({
      description: "How the reminder should sound; the app's AI writes it",
    }),
  ),
  enabled: optional(Schema.Boolean),
  icon: optional(TimerIcon),
  color: optional(HexColor.annotate({ description: "Like #4f8fea" })),
};

export const TOOLS = {
  get_workspace: tool({
    title: "Look at the workspace",
    description:
      "The user's open tasks with all their steps, their care timers and the current or last focus session. Call it first: the other tools need the ids it returns.",
    input: Schema.Struct({
      includeDone: optional(
        Schema.Boolean.annotate({ description: "Also return finished tasks (default false)" }),
      ),
    }),
    readOnly: true,
    run: ({ includeDone }) =>
      Effect.gen(function* () {
        const { tasks, timers, session } = yield* (yield* Coach).snapshot;
        const roots = tasks.filter((one) => one.parentId === null);
        return {
          now: iso(yield* Clock.currentTimeMillis),
          tasks: roots
            .filter((root) => includeDone || root.status === "open")
            .map((root) => ({
              ...taskView(root),
              steps: tasks.filter((one) => one.parentId === root.id).map(taskView),
            })),
          timers: timers.map(timerView),
          session: session && sessionView(session),
        };
      }),
  }),
  add_tasks: tool({
    title: "Add tasks",
    description:
      "Adds one or more tasks, each optionally broken into steps. Prefer one call with everything over many calls: the user sees and undoes it as one change.",
    input: Schema.Struct({
      tasks: Schema.Array(
        Schema.Struct({
          title,
          ...details,
          urgency,
          parentId: optional(
            Id.annotate({ description: "Set it to add this as a step of an existing task" }),
          ),
          steps: optional(
            Schema.Array(Schema.Struct({ title, ...details })).check(
              Schema.isMaxLength(LIMITS.stepsPerTask),
            ),
          ),
        }),
      ).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
    }),
    run: ({ tasks }) =>
      Coach.use((coach) =>
        Effect.map(coach.createTasks(tasks), (created) => ({ added: created.map(taskView) })),
      ),
  }),
  update_task: tool({
    title: "Change a task",
    description:
      'Changes the given fields of a task or step. Set status to "done" to finish it, which the user gets a short cheer for, or to "open" to reopen it. A null estimate removes it.',
    input: Schema.Struct({
      id,
      title: optional(title),
      ...details,
      urgency,
      status: optional(TaskStatus),
    }),
    run: ({ id, ...body }) =>
      Coach.use((coach) => Effect.map(coach.updateTask(id, body), taskView)),
  }),
  delete_task: tool({
    title: "Delete a task",
    description: "Deletes a task and its steps. To finish a task, use update_task instead.",
    input: Schema.Struct({ id }),
    destructive: true,
    run: ({ id }) => Coach.use((coach) => Effect.as(coach.deleteTask(id), { deleted: id })),
  }),
  add_timer: tool({
    title: "Add a care timer",
    description:
      "Adds a recurring reminder to take care of oneself (drink, stretch, rest the eyes), which fires during focus sessions.",
    input: Schema.Struct({ label, intervalSeconds, ...timerDetails }),
    run: (body) => Coach.use((coach) => Effect.map(coach.createTimer(body), timerView)),
  }),
  update_timer: tool({
    title: "Change a care timer",
    description: "Changes the given fields of a care timer; enabled turns it on or off.",
    input: Schema.Struct({
      id,
      label: optional(label),
      intervalSeconds: optional(intervalSeconds),
      ...timerDetails,
    }),
    run: ({ id, ...body }) =>
      Coach.use((coach) => Effect.map(coach.updateTimer(id, body), timerView)),
  }),
  delete_timer: tool({
    title: "Delete a care timer",
    description: "Deletes a care timer. To pause it, use update_timer with enabled false.",
    input: Schema.Struct({ id }),
    destructive: true,
    run: ({ id }) => Coach.use((coach) => Effect.as(coach.deleteTimer(id), { deleted: id })),
  }),
  start_session: tool({
    title: "Start a focus session",
    description:
      "Starts a focus session and its care timers. Does nothing if one is running; refuses while the last one is being wrapped up.",
    input: nothing,
    run: () => Coach.use((coach) => Effect.map(coach.startSession(), sessionView)),
  }),
  end_session: tool({
    title: "End the focus session",
    description: "Ends the running focus session and returns its debrief.",
    input: nothing,
    run: () => Coach.use((coach) => Effect.map(coach.endSession(), sessionView)),
  }),
};
export type ToolName = keyof typeof TOOLS;

// Agents read these, so they hold what helps an agent and not the bookkeeping.
const taskView = ({ id, title, notes, status, estimateMinutes, urgency }: Task) => ({
  id,
  title,
  status,
  ...(notes === "" ? {} : { notes }),
  ...(estimateMinutes === null ? {} : { estimateMinutes }),
  ...(urgency === null ? {} : { urgency }),
});
const timerView = ({ id, label, purpose, instructions, intervalSeconds, enabled }: CareTimer) => ({
  id,
  label,
  enabled,
  intervalSeconds,
  purpose,
  instructions,
});
const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());
const sessionView = ({ status, startedAt, endedAt, debrief }: Session) => ({
  status,
  startedAt: iso(startedAt),
  endedAt: iso(endedAt),
  debrief,
});
