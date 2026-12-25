import { z } from "zod";

/** Limits shared by the API and the store. */
export const LIMITS = {
  taskTitle: 200,
  taskNotes: 2_000,
  tasksTotal: 500,
  stepsPerTask: 20,
  estimateMinutes: 600,
  timerLabel: 120,
  timerPurpose: 240,
  timerInstructions: 1_000,
  timersTotal: 20,
  timerIntervalSeconds: { min: 1, max: 24 * 60 * 60 },
} as const;

export const Id = z.string().min(1).max(64);
export const Timestamp = z.number().int().nonnegative();

export const TaskStatus = z.enum(["open", "done"]);

export const Task = z.object({
  id: Id,
  title: z.string().min(1).max(LIMITS.taskTitle),
  notes: z.string().max(LIMITS.taskNotes),
  status: TaskStatus,
  /** A step of another task, one level deep. */
  parentId: Id.nullable(),
  estimateMinutes: z.number().int().min(1).max(LIMITS.estimateMinutes).nullable(),
  order: z.number(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  completedAt: Timestamp.nullable(),
});
export type Task = z.infer<typeof Task>;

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
export const TimerIcon = z.enum(TIMER_ICONS);
export type TimerIcon = z.infer<typeof TimerIcon>;
export const HexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const CareTimer = z.object({
  id: Id,
  label: z.string().min(1).max(LIMITS.timerLabel),
  /** What the break is for, shown on the card ("Drink some water"). */
  purpose: z.string().max(LIMITS.timerPurpose),
  /** How the user wants to be nudged; fed to the nudge prompt as user data. */
  instructions: z.string().max(LIMITS.timerInstructions),
  intervalSeconds: z
    .number()
    .int()
    .min(LIMITS.timerIntervalSeconds.min)
    .max(LIMITS.timerIntervalSeconds.max),
  enabled: z.boolean(),
  icon: TimerIcon,
  color: HexColor,
  isDefault: z.boolean(),
  /** Next server-side fire time while a session is active, otherwise null. */
  nextFireAt: Timestamp.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type CareTimer = z.infer<typeof CareTimer>;

export const SessionStatus = z.enum(["active", "wrapping_up", "ended"]);
export const SessionEndReason = z.enum(["user", "max_length"]);

export const Session = z.object({
  id: Id,
  status: SessionStatus,
  startedAt: Timestamp,
  endedAt: Timestamp.nullable(),
  endReason: SessionEndReason.nullable(),
  /** Hard stop for care timers; the session ends by itself at this time. */
  maxEndsAt: Timestamp,
  debrief: z.string().nullable(),
  debriefSource: z.enum(["ai", "fallback"]).nullable(),
});
export type Session = z.infer<typeof Session>;

export const TextSource = z.enum(["ai", "fallback"]);
export type TextSource = z.infer<typeof TextSource>;

export const Nudge = z.object({
  id: Id,
  sessionId: Id,
  timerId: Id,
  timerLabel: z.string(),
  message: z.string(),
  source: TextSource,
  firedAt: Timestamp,
});
export type Nudge = z.infer<typeof Nudge>;

export const Hype = z.object({
  taskId: Id,
  taskTitle: z.string(),
  sessionId: Id.nullable(),
  /** Null while the coach is still writing it. */
  message: z.string().nullable(),
  source: TextSource.nullable(),
  createdAt: Timestamp,
});
export type Hype = z.infer<typeof Hype>;

/** What a model request was for. `chat` only appears on rows logged before the coach chat was removed. */
export const Trigger = z.enum(["chat", "hype", "nudge", "wrapup"]);
export type Trigger = z.infer<typeof Trigger>;

export const TurnOutcome = z.enum(["ok", "error", "aborted", "length", "budget_exhausted"]);
export type TurnOutcome = z.infer<typeof TurnOutcome>;

/** One model request. */
export const TurnLogEntry = z.object({
  id: Id,
  at: Timestamp,
  trigger: Trigger,
  /** The durable task the text was written for. */
  runId: z.string().nullable(),
  provider: z.string(),
  model: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().nullable(),
  latencyMs: z.number().int().nonnegative().nullable(),
  outcome: TurnOutcome,
  error: z.string().nullable(),
});
export type TurnLogEntry = z.infer<typeof TurnLogEntry>;

export const BudgetStatus = z.object({
  dailyTokenLimit: z.number().int().nonnegative(),
  tokensUsedToday: z.number().int().nonnegative(),
});
export type BudgetStatus = z.infer<typeof BudgetStatus>;
