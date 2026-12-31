import { useEffect, useState } from "react";

import { useActions, useAppState } from "../state/client.tsx";
import type { State, UiError } from "../state/types.ts";

const selectLive = (state: State) => state.connection.status === "open";

/**
 * Loads a list that live updates keep current, and again whenever the connection is back: what happened meanwhile is
 * not sent again. Returns why the last load failed.
 */
export function useLiveLoad(list: "loadTurns" | "loadChanges"): UiError | null {
  const actions = useActions();
  const live = useAppState(selectLive);
  const [error, setError] = useState<UiError | null>(null);
  useEffect(() => {
    if (live) void actions[list]().then(setError);
  }, [live, actions, list]);
  return error;
}
