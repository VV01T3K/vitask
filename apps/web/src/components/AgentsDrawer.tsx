import type { AgentChange, ConnectedAgent } from "@vitask/protocol";
import { Bot, Check, Copy, TriangleAlert, Undo2 } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { useLiveLoad } from "../hooks/useLiveLoad.ts";
import { useServerNow } from "../hooks/useServerNow.ts";
import { describeChange, RISK } from "../lib/changes.ts";
import { destination } from "../lib/destination.ts";
import { describeError } from "../lib/errors.ts";
import { relTime } from "../lib/format.ts";
import { authClient } from "../state/auth.ts";
import { useActions, useAppState } from "../state/client.tsx";
import type { State, UiError } from "../state/types.ts";
import { buttonClass, cx, Drawer, ErrorText, SectionLabel } from "./ui.tsx";

const selectChanges = (state: State) => state.changes;
const selectLoaded = (state: State) => state.changesLoaded;

/** The user's own agents: how to connect one, which are connected, and what they did. */
export function AgentsDrawer({ onClose }: { onClose: () => void }) {
  const { data: session, isPending } = authClient.useSession();
  return (
    <Drawer className="max-w-[560px]" onClose={onClose} title="Your agents">
      <div className="flex min-h-0 flex-1 flex-col gap-7 overflow-auto px-5 py-5">
        {isPending ? null : session ? <Connections /> : <SaveFirst />}
        <Changes />
      </div>
    </Drawer>
  );
}

function SaveFirst() {
  return (
    <p className="text-vitask-text-secondary text-[13px] leading-relaxed">
      Claude, ChatGPT, Cursor and other AI apps can work with your tasks and timers here. An agent
      signs in to your account, so save your workspace first: close this and choose{" "}
      <strong className="text-vitask-text-primary font-medium">Save workspace</strong>.
    </p>
  );
}

function Connections() {
  const actions = useActions();
  const headingId = useId();
  const [agents, setAgents] = useState<readonly ConnectedAgent[] | null>(null);
  const [error, setError] = useState<UiError | null>(null);
  const now = useServerNow(30_000);

  const load = useCallback(async () => {
    const answer = await actions.connectedAgents();
    if ("code" in answer) return setError(answer);
    setError(null);
    setAgents(answer);
  }, [actions]);

  // Connecting an agent happens in another tab or app, so look again when the user comes back.
  useEffect(() => {
    void load();
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [load]);

  async function disconnect(id: string) {
    const failure = await actions.disconnectAgent(id);
    await load();
    if (failure) setError(failure);
  }

  return (
    <>
      <section className="flex flex-col gap-3">
        <p className="text-vitask-text-secondary text-[13px] leading-relaxed">
          Claude, ChatGPT, Cursor and other AI apps can work with your tasks and timers here. Give
          the app this address where it asks for an MCP server or a custom connector. It then opens
          this site for you to allow it.
        </p>
        <CopyField label="vitask's MCP address" value={`${window.location.origin}/mcp`} />
      </section>
      <section aria-labelledby={headingId} className="flex flex-col gap-2">
        <SectionLabel id={headingId}>Connected</SectionLabel>
        {error ? <ErrorText>{describeError(error)}</ErrorText> : null}
        {agents?.length === 0 ? <Empty>// no agents yet.</Empty> : null}
        <ul className="flex flex-col">
          {agents?.map((agent) => (
            <li
              className="border-vitask-border flex items-center gap-3 border-b py-2 last:border-b-0"
              key={agent.id}
            >
              <Bot aria-hidden="true" className="text-vitask-teal shrink-0" size={16} />
              <div className="min-w-0 flex-1">
                <p className="text-vitask-text-primary truncate text-[13px]">{agent.name}</p>
                <p className="text-vitask-text-tertiary text-xs">
                  {[...new Set(agent.redirectUris.map(destination))].filter(Boolean).join(", ")} ·
                  connected {relTime(agent.connectedAt, now)}
                </p>
              </div>
              <button
                aria-label={`Disconnect ${agent.name}`}
                className={cx(buttonClass.secondary, "px-3 py-1.5")}
                onClick={() => void disconnect(agent.id)}
                type="button"
              >
                Disconnect
              </button>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

function Changes() {
  const changes = useAppState(selectChanges);
  const loaded = useAppState(selectLoaded);
  const error = useLiveLoad("loadChanges");
  const now = useServerNow(30_000);
  const headingId = useId();

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <SectionLabel id={headingId}>What they did</SectionLabel>
      {error ? <ErrorText>{describeError(error)}</ErrorText> : null}
      {loaded && changes.length === 0 ? <Empty>// nothing yet.</Empty> : null}
      <ul className="flex flex-col">
        {changes.map((change) => (
          <ChangeRow change={change} key={change.id} now={now} />
        ))}
      </ul>
    </section>
  );
}

function ChangeRow({ change, now }: { change: AgentChange; now: number }) {
  const actions = useActions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<UiError | null>(null);
  const what = describeChange(change);
  const undone = change.undoneAt !== null;

  async function undo() {
    setBusy(true);
    setError(await actions.undoChange(change.id));
    setBusy(false);
  }

  return (
    <li className="border-vitask-border flex items-center gap-3 border-b py-2 last:border-b-0">
      <div className="min-w-0 flex-1">
        <p
          className={cx(
            "text-[13px] leading-snug [overflow-wrap:anywhere]",
            undone ? "text-vitask-text-tertiary line-through" : "text-vitask-text-primary",
          )}
        >
          {what}
        </p>
        <p className="text-vitask-text-tertiary text-xs">
          {change.agentName}, {relTime(change.at, now)}
          {undone ? ", undone" : ""}
        </p>
        {change.risk && !undone ? (
          <p className="text-vitask-amber mt-0.5 flex items-center gap-1.5 text-xs">
            <TriangleAlert aria-hidden="true" className="shrink-0" size={12} />
            {RISK[change.risk]}
          </p>
        ) : null}
        {error ? (
          <p className="text-vitask-coral text-xs" role="alert">
            {describeError(error)}
          </p>
        ) : null}
      </div>
      {change.undoable ? (
        <button
          aria-label={`Undo: ${what}`}
          className={cx(buttonClass.secondary, "px-3 py-1.5")}
          disabled={busy}
          onClick={() => void undo()}
          type="button"
        >
          <Undo2 aria-hidden="true" size={13} />
          Undo
        </button>
      ) : null}
    </li>
  );
}

function Empty({ children }: { children: string }) {
  return <p className="font-vitask-mono text-vitask-text-tertiary text-[12px]">{children}</p>;
}

function CopyField({ label, value }: { label: string; value: string }) {
  const [result, setResult] = useState<"Copied" | "Copy failed" | null>(null);
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    window.clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(value);
      setResult("Copied");
    } catch {
      setResult("Copy failed");
    }
    timer.current = window.setTimeout(() => setResult(null), 2000);
  }

  return (
    <div className="border-vitask-border bg-vitask-bg flex items-center gap-2 rounded border py-1 pr-1 pl-3">
      <code className="font-vitask-mono text-vitask-text-primary min-w-0 flex-1 text-[13px] [overflow-wrap:anywhere]">
        {value}
      </code>
      <span className="text-vitask-text-secondary text-xs" role="status">
        {result}
      </span>
      <button
        aria-label={`Copy ${label}`}
        className={buttonClass.icon}
        onClick={() => void copy()}
        type="button"
      >
        {result === "Copied" ? (
          <Check aria-hidden="true" className="text-vitask-green" size={15} />
        ) : (
          <Copy aria-hidden="true" size={15} />
        )}
      </button>
    </div>
  );
}
