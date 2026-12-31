import * as Schema from "effect/Schema";

/** Limits shared by the API and the store. */
export const LIMITS = {
  taskTitle: 200,
  taskNotes: 2_000,
  tasksTotal: 500,
  stepsPerTask: 20,
  /** Characters of the notes that the coach splits into tasks at once, and the lines in them. */
  dumpText: 4_000,
  dumpItems: 100,
  estimateMinutes: 600,
  timerLabel: 120,
  timerPurpose: 240,
  timerInstructions: 1_000,
  timersTotal: 20,
  timerIntervalSeconds: { min: 1, max: 24 * 60 * 60 },
} as const;

const text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const wholeBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

export const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const Timestamp = Count;

export const TaskTitle = text(LIMITS.taskTitle).check(Schema.isMinLength(1));
export const TaskNotes = text(LIMITS.taskNotes);
export const TaskStatus = Schema.Literals(["open", "done"]);
export const EstimateMinutes = wholeBetween(1, LIMITS.estimateMinutes);

export const Urgency = Schema.Literals(["now", "soon", "someday"]);
export type Urgency = typeof Urgency.Type;
/** A calendar day, such as 2027-01-05. */
export const Day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));

export const Task = Schema.Struct({
  id: Id,
  title: TaskTitle,
  notes: TaskNotes,
  status: TaskStatus,
  /** A step of another task, one level deep. */
  parentId: Schema.NullOr(Id),
  estimateMinutes: Schema.NullOr(EstimateMinutes),
  /** What the user, or their agent, chose; null leaves it to the coach (see `urgencyOf`). */
  urgency: Schema.NullOr(Urgency),
  order: Schema.Finite,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  completedAt: Schema.NullOr(Timestamp),
});
export type Task = typeof Task.Type;

export const TIMER_ICONS = [
  "clock",
  "timer",
  "alarm",
  "bell",
  "hourglass",
  "hydration",
  "coffee",
  "focus",
  "pulse",
  "workout",
  "energy",
  "warm",
  "sun",
  "night",
] as const;
export const TimerIcon = Schema.Literals(TIMER_ICONS);
export type TimerIcon = typeof TimerIcon.Type;
export const HexColor = Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/));

export const TimerLabel = text(LIMITS.timerLabel).check(Schema.isMinLength(1));
export const TimerPurpose = text(LIMITS.timerPurpose);
export const TimerInstructions = text(LIMITS.timerInstructions);
export const TimerInterval = wholeBetween(
  LIMITS.timerIntervalSeconds.min,
  LIMITS.timerIntervalSeconds.max,
);

export const CareTimer = Schema.Struct({
  id: Id,
  label: TimerLabel,
  /** What the break is for, shown on the card ("Drink some water"). */
  purpose: TimerPurpose,
  /** How the user wants to be nudged; fed to the nudge prompt as user data. */
  instructions: TimerInstructions,
  intervalSeconds: TimerInterval,
  enabled: Schema.Boolean,
  icon: TimerIcon,
  color: HexColor,
  isDefault: Schema.Boolean,
  /** Next server-side fire time while a session is active, otherwise null. */
  nextFireAt: Schema.NullOr(Timestamp),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type CareTimer = typeof CareTimer.Type;

export const SessionStatus = Schema.Literals(["active", "wrapping_up", "ended"]);
export const SessionEndReason = Schema.Literals(["user", "max_length"]);

export const TextSource = Schema.Literals(["ai", "fallback"]);
export type TextSource = typeof TextSource.Type;

export const Session = Schema.Struct({
  id: Id,
  status: SessionStatus,
  startedAt: Timestamp,
  endedAt: Schema.NullOr(Timestamp),
  endReason: Schema.NullOr(SessionEndReason),
  /** Hard stop for care timers; the session ends by itself at this time. */
  maxEndsAt: Timestamp,
  debrief: Schema.NullOr(Schema.String),
  debriefSource: Schema.NullOr(TextSource),
});
export type Session = typeof Session.Type;

export const Nudge = Schema.Struct({
  id: Id,
  sessionId: Id,
  timerId: Id,
  timerLabel: Schema.String,
  message: Schema.String,
  source: TextSource,
  firedAt: Timestamp,
  /** When the user dealt with it. Until then the latest nudge of a timer waits for them. */
  dismissedAt: Schema.NullOr(Timestamp),
});
export type Nudge = typeof Nudge.Type;

export const Hype = Schema.Struct({
  taskId: Id,
  taskTitle: Schema.String,
  sessionId: Schema.NullOr(Id),
  /** Null while the coach is still writing it. */
  message: Schema.NullOr(Schema.String),
  source: Schema.NullOr(TextSource),
  createdAt: Timestamp,
});
export type Hype = typeof Hype.Type;

/** The coach's guess at how long a task takes, for a task without an estimate. */
export const TaskSize = Schema.Struct({ taskId: Id, minutes: EstimateMinutes });
export type TaskSize = typeof TaskSize.Type;

/** The coach's guess at when a task should be done. */
export const TaskTiming = Schema.Struct({
  taskId: Id,
  urgency: Urgency,
  /** The day the task names, if any. */
  dueOn: Schema.NullOr(Day),
  /** It is so big or vague that the user may not know how to begin. */
  stuck: Schema.Boolean,
});
export type TaskTiming = typeof TaskTiming.Type;

/** The task the coach suggests to start a session with. */
export const NextTask = Schema.Struct({ sessionId: Id, taskId: Id });
export type NextTask = typeof NextTask.Type;

/** What a user's own agent (Claude, ChatGPT, Cursor...) can do in the workspace over MCP. */
export const AgentAction = Schema.Literals([
  "task.created",
  "task.updated",
  "task.completed",
  "task.reopened",
  "task.deleted",
  "timer.created",
  "timer.updated",
  "timer.deleted",
  "session.started",
  "session.ended",
]);
export type AgentAction = typeof AgentAction.Type;

/** Why the user should look at a change: something that matters may be lost, or it asks for money or a secret. */
export const ChangeRisk = Schema.Literals(["loss", "secrets"]);
export type ChangeRisk = typeof ChangeRisk.Type;

/** One thing such an agent did, applied at once; the user can undo it afterwards. */
export const AgentChange = Schema.Struct({
  id: Id,
  at: Timestamp,
  agentName: Schema.String,
  action: AgentAction,
  /** The task or timer it was about, as it was called then; empty for a session. */
  title: Schema.String,
  /** The fields an update changed. */
  fields: Schema.Array(Schema.String),
  /** False once it is undone, and for sessions. The server can still refuse, when it was changed again since. */
  undoable: Schema.Boolean,
  /** Null when the coach sees none, has not looked yet or cannot. */
  risk: Schema.NullOr(ChangeRisk),
  undoneAt: Schema.NullOr(Timestamp),
});
export type AgentChange = typeof AgentChange.Type;

/** An agent the user has let into their workspace. */
export const ConnectedAgent = Schema.Struct({
  id: Schema.String,
  /** What it calls itself; nobody checked it. */
  name: Schema.String,
  /** Where its app may receive access, which says who it really is. */
  redirectUris: Schema.Array(Schema.String),
  connectedAt: Timestamp,
});
export type ConnectedAgent = typeof ConnectedAgent.Type;

/** An agent's own name for itself, short and without characters that hide or reorder text. */
export const agentName = (name: string | null | undefined) =>
  name?.replace(/\p{C}/gu, "").trim().slice(0, 60) || "An agent";

/** What a model request was for. */
/** The `agentName` of what the coach itself changed. */
export const COACH_NAME = "Coach";

export const Trigger = Schema.Literals([
  "hype",
  "nudge",
  "wrapup",
  "size",
  "next",
  "risk",
  "timing",
  "split",
  "steps",
]);
export type Trigger = typeof Trigger.Type;

export const TurnOutcome = Schema.Literals(["ok", "error", "length", "budget_exhausted"]);
export type TurnOutcome = typeof TurnOutcome.Type;

/** One model request. */
export const TurnLogEntry = Schema.Struct({
  id: Id,
  at: Timestamp,
  trigger: Trigger,
  /** What it was for, such as `hype:<task id>`. */
  runId: Schema.NullOr(Schema.String),
  provider: Schema.String,
  model: Schema.String,
  inputTokens: Count,
  outputTokens: Count,
  cacheReadTokens: Count,
  costUsd: Schema.NullOr(Schema.Finite),
  latencyMs: Schema.NullOr(Count),
  outcome: TurnOutcome,
  error: Schema.NullOr(Schema.String),
});
export type TurnLogEntry = typeof TurnLogEntry.Type;

export const BudgetStatus = Schema.Struct({
  dailyTokenLimit: Count,
  tokensUsedToday: Count,
});
export type BudgetStatus = typeof BudgetStatus.Type;
