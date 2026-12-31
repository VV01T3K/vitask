import { useSyncExternalStore } from "react";

const KEY = "vitask-notifications";
const listeners = new Set<() => void>();

/** Not on an iPhone before the app is on its home screen, nor on the dev server, which has no service worker. */
export const canNotify =
  import.meta.env.PROD && "Notification" in window && "serviceWorker" in navigator;

type Policy = { createScriptURL: (url: string) => string };
type Page = typeof globalThis & {
  trustedTypes?: { createPolicy: (name: string, rules: Policy) => Policy };
};

/** Starts the service worker (public/sw.js). Without it the app works too, only not offline. */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;
  const url = "/sw.js";
  // The page's Content-Security-Policy takes a script's address only from a policy like this one.
  const policy = (globalThis as Page).trustedTypes?.createPolicy("vitask-sw", {
    createScriptURL: () => url,
  });
  navigator.serviceWorker
    .register(policy ? policy.createScriptURL(url) : url)
    .catch((error: unknown) => console.warn("The app will not open offline:", error));
}

function isOn(): boolean {
  try {
    return canNotify && Notification.permission === "granted" && localStorage.getItem(KEY) === "on";
  } catch {
    return false; // storage is blocked
  }
}

function remember(value: "on" | "off") {
  try {
    localStorage.setItem(KEY, value);
  } catch {
    // Storage is blocked: they stay off.
  }
  for (const listener of listeners) listener();
}

/** Whether this browser shows system notifications, and a way to change it; resolves to whether they are on. */
export function useNotifications(): [boolean, (on: boolean) => Promise<boolean>] {
  const on = useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, isOn);
  return [
    on,
    async (wanted) => {
      if (wanted) await Notification.requestPermission();
      remember(wanted ? "on" : "off");
      return isOn();
    },
  ];
}

/** Shows a system notification, unless the user is looking at the app. */
export async function notify(message: { title: string; body: string; tag: string }): Promise<void> {
  if (!isOn()) return;
  const { active } = await navigator.serviceWorker.ready;
  active?.postMessage(message);
}
