import { Activity, Bot, Loader2 } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { describeError } from "../lib/errors.ts";
import { connect, useAppState, useClient } from "../state/client.tsx";
import type { State, UiError } from "../state/types.ts";
import { AccountMenu } from "./AccountMenu.tsx";
import { ActivityDrawer } from "./ActivityDrawer.tsx";
import { AgentsDrawer } from "./AgentsDrawer.tsx";
import { ConnectionBadge } from "./ConnectionBadge.tsx";
import { Header } from "./Header.tsx";
import { HumanCheck } from "./HumanCheck.tsx";
import { Notifications } from "./Notifications.tsx";
import { SessionHeader } from "./session/SessionHeader.tsx";
import { TasksPanel } from "./tasks/TasksPanel.tsx";
import { TimersPanel } from "./timers/TimersPanel.tsx";
import { buttonClass, ErrorText } from "./ui.tsx";

const selectReady = (state: State) => state.server !== null;

export function Dashboard() {
  const client = useClient();
  const ready = useAppState(selectReady);
  const [bootError, setBootError] = useState<UiError | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState<"agents" | "activity" | null>(null);

  // The HTTP snapshot sets the workspace cookie; only then can the WebSocket connect.
  useEffect(() => {
    let stop: (() => void) | undefined;
    let cancelled = false;
    void client.actions.bootstrap().then((error) => {
      if (cancelled) return;
      setBootError(error);
      if (!error) stop = connect(client);
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [client, attempt]);

  return (
    <div className="flex min-h-full flex-col">
      <Header>
        {ready ? <ConnectionBadge /> : null}
        <HeaderButton
          icon={<Bot aria-hidden="true" size={14} />}
          label="Your agents"
          onClick={() => setOpen("agents")}
        >
          Agents
        </HeaderButton>
        <HeaderButton
          icon={<Activity aria-hidden="true" size={14} />}
          label="AI activity"
          onClick={() => setOpen("activity")}
        >
          Activity
        </HeaderButton>
        <AccountMenu />
      </Header>
      <div className="vitask-surface font-vitask-body text-vitask-text-primary flex-1">
        {!ready ? (
          <main className="mx-auto flex max-w-md flex-col items-center gap-4 px-6 py-24 text-center">
            {bootError ? (
              <>
                <ErrorText>{describeError(bootError)}</ErrorText>
                <button
                  className={buttonClass.primary}
                  onClick={() => setAttempt((n) => n + 1)}
                  type="button"
                >
                  Try again
                </button>
              </>
            ) : (
              <p
                className="font-vitask-mono text-vitask-text-tertiary inline-flex items-center gap-2 text-[13px]"
                role="status"
              >
                <Loader2 aria-hidden="true" className="animate-spin" size={14} /> loading your
                workspace
              </p>
            )}
          </main>
        ) : (
          <main className="mx-auto flex w-full max-w-[1200px] flex-col gap-4 p-4 sm:p-6">
            <SessionHeader />
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[3fr_2fr]">
              <TasksPanel />
              <TimersPanel />
            </div>
          </main>
        )}
      </div>
      {ready ? <Notifications /> : null}
      {ready ? <HumanCheck /> : null}
      {open === "activity" ? <ActivityDrawer onClose={() => setOpen(null)} /> : null}
      {open === "agents" ? <AgentsDrawer onClose={() => setOpen(null)} /> : null}
    </div>
  );
}

/** On a phone only the icon shows. */
function HeaderButton({
  icon,
  label,
  onClick,
  children,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      aria-label={label}
      className="border-vitask-border bg-vitask-surface text-vitask-text-secondary hover:border-vitask-border-bright hover:bg-vitask-elevated hover:text-vitask-text-primary inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[12px]"
      onClick={onClick}
      type="button"
    >
      {icon}
      <span className="hidden sm:inline">{children}</span>
    </button>
  );
}
