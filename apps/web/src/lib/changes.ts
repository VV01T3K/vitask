import type { AgentAction, AgentChange, ChangeRisk } from "@vitask/protocol";

const DID: Record<AgentAction, string> = {
  "task.created": "Added task",
  "task.updated": "Changed task",
  "task.completed": "Finished task",
  "task.reopened": "Reopened task",
  "task.deleted": "Deleted task",
  "timer.created": "Added timer",
  "timer.updated": "Changed timer",
  "timer.deleted": "Deleted timer",
  "session.started": "Started a focus session",
  "session.ended": "Ended the focus session",
};
const FIELD: Record<string, string> = {
  enabled: "on or off",
  estimateMinutes: "estimate",
  intervalSeconds: "interval",
  label: "name",
  urgency: "when",
};

/** Shown with a change that the user may want to undo. */
export const RISK: Record<ChangeRisk, string> = {
  loss: "Check this: something important may be lost.",
  secrets: "Careful: this asks for money or a secret.",
};

/** What an agent did, as a line for the user: "Finished task: Report (title, estimate)". */
export function describeChange({ action, title, fields }: AgentChange): string {
  // The status is what the action says.
  const others = fields.filter((field) => field !== "status");
  const changed =
    others.length > 0 ? ` (${others.map((field) => FIELD[field] ?? field).join(", ")})` : "";
  return title === "" ? DID[action] : `${DID[action]}: ${title}${changed}`;
}
