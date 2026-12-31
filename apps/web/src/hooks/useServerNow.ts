import { useAppState } from "../state/client.tsx";
import type { State } from "../state/types.ts";
import { useNow } from "./useNow.ts";

const selectOffset = (state: State) => state.clockOffsetMs;

/** The server's time, for everything the server dated: the local clock can be wrong. Refreshed every `everyMs`. */
export function useServerNow(everyMs: number): number {
  return useNow(everyMs, useAppState(selectOffset));
}
