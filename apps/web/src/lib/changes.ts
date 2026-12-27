import type { AgentAction, AgentChange } from "@vitask/protocol";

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
  estimateMinutes: "estimate",
  intervalSeconds: "interval",
  label: "name",
};

/** What an agent did, as a line for the user: "Changed task: Report (title, estimate)". */
export function describeChange({ action, title, fields }: AgentChange): string {
  const changed =
    action.endsWith(".updated") && fields.length > 0
      ? ` (${fields.map((field) => FIELD[field] ?? field).join(", ")})`
      : "";
  return title === "" ? DID[action] : `${DID[action]}: ${title}${changed}`;
}
