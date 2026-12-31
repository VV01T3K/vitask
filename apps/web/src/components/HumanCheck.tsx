import { useEffect, useRef } from "react";
import { toast } from "sonner";

import { useTheme } from "../lib/theme.ts";
import { loadTurnstile } from "../lib/turnstile.ts";
import { useActions } from "../state/client.tsx";

const FAILED =
  "Could not check that you are human, so the coach uses its standard messages. Reload the page to try again.";

/** Has Cloudflare check the visitor, if this workspace needs that. Most people see nothing of it. */
export function HumanCheck() {
  const actions = useActions();
  const [theme] = useTheme();
  const host = useRef<HTMLDivElement>(null);
  const colors = useRef(theme);
  colors.current = theme;

  useEffect(() => {
    let stopped = false;
    let remove: (() => void) | undefined;
    const stop = () => {
      stopped = true;
      remove?.();
      remove = undefined;
    };
    const fail = () => {
      if (stopped) return;
      stop();
      toast.warning(FAILED, { id: "human-check", duration: 15_000 });
    };
    const run = async () => {
      const sitekey = await actions.humanCheck();
      if (sitekey === null || stopped) return;
      const turnstile = await loadTurnstile();
      if (stopped || !host.current) return;
      const widget = turnstile.render(host.current, {
        sitekey,
        theme: colors.current,
        appearance: "interaction-only",
        callback: (token) => void actions.confirmHuman(token).then(stop, fail),
        "error-callback": () => {
          fail();
          return true;
        },
      });
      remove = () => turnstile.remove(widget);
    };
    run().catch(fail);
    return stop;
  }, [actions]);

  return <div className="fixed right-4 bottom-4 z-50" ref={host} />;
}
