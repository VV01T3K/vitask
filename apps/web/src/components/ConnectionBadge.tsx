import { RotateCw } from "lucide-react";

import { useNow } from "../hooks/useNow.ts";
import { useAppState, useClient } from "../state/client.tsx";
import { cx } from "./ui.tsx";

/** Live / reconnecting / offline, always visible in the header. */
export function ConnectionBadge() {
  const connection = useAppState((state) => state.connection);
  const { socket } = useClient();
  const now = useNow(1000);

  const reconnecting = connection.status === "reconnecting";
  const label = connection.status === "open" ? "live" : connection.status;
  const seconds = reconnecting ? Math.ceil((connection.retryAt - now) / 1000) : 0;
  const tone =
    connection.status === "open"
      ? "bg-vitask-green"
      : connection.status === "offline"
        ? "bg-vitask-coral"
        : "bg-vitask-amber";

  return (
    <span className="font-vitask-mono text-vitask-text-tertiary flex items-center gap-2 text-[11px] tracking-[0.08em] uppercase">
      <span
        className="inline-flex items-center gap-2"
        role="status"
        title={
          connection.status === "open"
            ? "Connected: changes arrive live"
            : "Changes will sync when the connection is back"
        }
      >
        <span aria-hidden="true" className={cx("inline-block size-1.5 rounded-full", tone)} />
        <span className={cx(reconnecting && "max-sm:sr-only")}>{label}</span>
      </span>
      {reconnecting ? (
        <>
          {/* Outside the status, which would be read out again every second. */}
          <span aria-hidden="true" className="w-6 tabular-nums max-sm:hidden">
            {seconds > 0 ? `${seconds}s` : "…"}
          </span>
          <button
            aria-label="Retry now"
            className="text-vitask-accent underline-offset-2 hover:underline max-sm:p-1.5"
            onClick={() => socket.checkNow()}
            type="button"
          >
            <span className="max-sm:hidden">retry now</span>
            <RotateCw aria-hidden="true" className="sm:hidden" size={14} />
          </button>
        </>
      ) : null}
    </span>
  );
}
