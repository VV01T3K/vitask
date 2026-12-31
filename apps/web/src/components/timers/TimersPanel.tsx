import type { CareTimer } from "@vitask/protocol";
import { Bell, BellOff, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { useAlarm } from "../../hooks/useAlarm.ts";
import { useServerNow } from "../../hooks/useServerNow.ts";
import { describeError } from "../../lib/errors.ts";
import { canNotify, useNotifications } from "../../lib/notifications.ts";
import { useActions, useAppState } from "../../state/client.tsx";
import type { State } from "../../state/types.ts";
import { viewTimers, waitingNudges } from "../../state/view.ts";
import { SectionLabel } from "../ui.tsx";
import { TimerCard } from "./TimerCard.tsx";
import { TimerModal } from "./TimerModal.tsx";

const selectOps = (state: State) => state.ops;
const selectServer = (state: State) => state.server;
const selectRinging = (state: State) => state.ringing;

export function TimersPanel() {
  const actions = useActions();
  const ops = useAppState(selectOps);
  const server = useAppState(selectServer);
  const ringing = useAppState(selectRinging);
  const now = useServerNow(1000);
  const timers = useMemo(() => viewTimers({ ops, server }), [ops, server]);
  const waiting = useMemo(() => waitingNudges({ ops, server }), [ops, server]);
  const [editing, setEditing] = useState<CareTimer | "new" | null>(null);
  const sessionActive = server?.session?.status === "active";
  const rings = ({ id }: CareTimer) => id in ringing && waiting.get(id)?.id === ringing[id];
  const alarmTimerId = timers.find(rings)?.id ?? null;
  useAlarm(alarmTimerId !== null);

  return (
    <section aria-labelledby="timers-heading" className="flex min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between">
        <SectionLabel id="timers-heading">care timers</SectionLabel>
        {canNotify ? <NotifyButton /> : null}
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        {timers.map((timer) => (
          <TimerCard
            alarm={timer.id === alarmTimerId}
            key={timer.id}
            now={now}
            nudge={waiting.get(timer.id)}
            onDelete={() => void actions.deleteTimer(timer.id)}
            onDone={(nudge) => void actions.dismissNudge(nudge)}
            onEdit={() => setEditing(timer)}
            onToggle={(enabled) =>
              void actions.updateTimer(timer.id, { enabled }).then((error) => {
                if (error) toast.error(describeError(error));
              })
            }
            ringing={rings(timer)}
            sessionActive={sessionActive}
            timer={timer}
          />
        ))}
        <button
          className="border-vitask-border text-vitask-text-tertiary hover:border-vitask-border-bright hover:text-vitask-accent hover:bg-vitask-accent/5 flex flex-col items-center justify-center gap-1.5 rounded-md border border-dashed bg-transparent px-3 py-5 transition hover:border-solid"
          onClick={() => setEditing("new")}
          type="button"
        >
          <Plus aria-hidden="true" size={20} strokeWidth={1.5} />
          <span className="text-[11px] tracking-[0.08em] uppercase">add timer</span>
        </button>
      </div>
      {editing !== null ? (
        <TimerModal
          onClose={() => setEditing(null)}
          timer={editing === "new" ? undefined : editing}
        />
      ) : null}
    </section>
  );
}

/** Turns on system notifications for nudges, for while the user is in another tab or app. */
function NotifyButton() {
  const [on, setOn] = useNotifications();

  async function toggle() {
    if ((await setOn(!on)) || on) return;
    toast.warning(
      "Your browser blocks notifications from vitask. Allow them in its site settings.",
    );
  }

  return (
    <button
      aria-pressed={on}
      className="text-vitask-text-secondary hover:text-vitask-accent inline-flex items-center gap-1.5 text-xs transition"
      onClick={() => void toggle()}
      title="Shows breaks as system notifications while vitask is open in the background"
      type="button"
    >
      {on ? <Bell aria-hidden="true" size={12} /> : <BellOff aria-hidden="true" size={12} />}
      {on ? "Notifications on" : "Notify me"}
    </button>
  );
}
