import { COACH_NAME } from "@vitask/protocol";
import { Bot, Sparkle, TriangleAlert, X } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { toast } from "sonner";

import { describeChange, RISK } from "../lib/changes.ts";
import { describeError } from "../lib/errors.ts";
import { notify } from "../lib/notifications.ts";
import { takeLostNotice } from "../state/auth.ts";
import { useClient } from "../state/client.tsx";
import { buttonClass, cx } from "./ui.tsx";

const TOAST_MS = 5000;
/** For what asks for a decision: a change with a risk, or tasks that the coach made of notes. */
const LONG_TOAST_MS = 20_000;

function ToastCard({
  from,
  title,
  message,
  toastId,
  duration = TOAST_MS,
  children,
}: {
  from: ReactNode;
  title: string;
  message: string;
  toastId: string | number;
  duration?: number;
  children?: ReactNode;
}) {
  return (
    <div className="vitask-hype-toast" role="status">
      <div className="vitask-hype-toast-body">
        <div className="vitask-hype-toast-header">
          <span className="text-vitask-teal font-vitask-mono inline-flex shrink-0 items-center gap-1 text-[10px] font-semibold tracking-[0.12em] uppercase">
            {from}
          </span>
          <span className="text-vitask-text-secondary min-w-0 flex-1 truncate text-[11px]">
            {title}
          </span>
          <button
            aria-label="Dismiss"
            className="vitask-hype-toast-close"
            onClick={() => toast.dismiss(toastId)}
            type="button"
          >
            <X aria-hidden="true" size={11} strokeWidth={2} />
          </button>
        </div>
        <p className="text-vitask-text-primary text-[13px] leading-[1.55] [overflow-wrap:anywhere]">
          {message}
        </p>
        {children}
      </div>
      <div
        aria-hidden="true"
        className="vitask-hype-toast-progress"
        style={{ animationDuration: `${duration}ms` }}
      />
    </div>
  );
}

const COACH = (
  <>
    <Sparkle aria-hidden="true" size={9} strokeWidth={2.5} />
    AI
  </>
);
const AGENT = (
  <>
    <Bot aria-hidden="true" size={11} strokeWidth={2.25} />
    Agent
  </>
);

/** Toasts for what the coach writes (a cheer for a finished task, a care nudge) and for what an agent changes. */
export function Notifications() {
  const { store, actions } = useClient();
  useEffect(() => {
    const notice = takeLostNotice();
    if (notice) toast.warning(notice, { duration: 15_000 });
  }, []);
  useEffect(
    () =>
      store.onMessage((message) => {
        if (message.type === "hype" && message.hype.message)
          toast.custom(
            (id) => (
              <ToastCard
                from={COACH}
                message={message.hype.message!}
                title={message.hype.taskTitle}
                toastId={id}
              />
            ),
            {
              duration: TOAST_MS,
              id: `hype-${message.hype.taskId}-${message.hype.createdAt}`,
            },
          );
        if (message.type === "nudge") {
          const { id: tag, message: body, timerLabel: title } = message.nudge;
          void notify({ title, body, tag });
          toast.custom(
            (id) => (
              <ToastCard
                from={COACH}
                message={message.nudge.message}
                title={message.nudge.timerLabel}
                toastId={id}
              />
            ),
            {
              duration: TOAST_MS,
              id: `nudge-${message.nudge.id}`,
            },
          );
        }
        if (message.type === "agent.change") {
          const { change } = message;
          if (change.undoneAt !== null) toast.dismiss(change.id);
          else {
            const byCoach = change.agentName === COACH_NAME;
            const duration = change.risk || byCoach ? LONG_TOAST_MS : TOAST_MS;
            toast.custom(
              (id) => (
                <ToastCard
                  duration={duration}
                  from={byCoach ? COACH : AGENT}
                  message={describeChange(change)}
                  title={change.agentName}
                  toastId={id}
                >
                  {change.risk ? (
                    <p className="text-vitask-amber flex items-center gap-1.5 text-xs">
                      <TriangleAlert aria-hidden="true" className="shrink-0" size={12} />
                      {RISK[change.risk]}
                    </p>
                  ) : null}
                  {change.undoable ? (
                    <button
                      className={cx(buttonClass.secondary, "self-start px-3 py-1")}
                      onClick={() =>
                        void actions.undoChange(change.id).then((error) => {
                          if (error) toast.error(describeError(error));
                        })
                      }
                      type="button"
                    >
                      Undo
                    </button>
                  ) : null}
                </ToastCard>
              ),
              { duration, id: change.id },
            );
          }
        }
      }),
    [store, actions],
  );
  return null;
}
