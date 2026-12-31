type Options = {
  readonly sitekey: string;
  readonly theme: "light" | "dark";
  /** Shows something only to visitors who have to click. */
  readonly appearance: "interaction-only";
  readonly callback: (token: string) => void;
  /** Answering true keeps Turnstile from logging the error itself. */
  readonly "error-callback": () => boolean;
};
export type Turnstile = {
  readonly render: (host: HTMLElement, options: Options) => string;
  readonly remove: (widgetId: string) => void;
};

/** Cloudflare changes this file as bots change, so it cannot be bundled or pinned to a hash. */
const API = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

type Policy = { createScriptURL: (url: string) => string };
type Page = typeof globalThis & {
  turnstile?: Turnstile;
  trustedTypes?: { createPolicy: (name: string, rules: Policy) => Policy };
};
const page = globalThis as Page;

let loading: Promise<Turnstile> | undefined;

/** Loads Cloudflare's script, once, and only for a visitor who needs it. */
export function loadTurnstile(): Promise<Turnstile> {
  loading ??= new Promise<Turnstile>((resolve, reject) => {
    const fail = () => {
      loading = undefined;
      reject(new Error("Turnstile did not load"));
    };
    const script = document.createElement("script");
    // The page's Content-Security-Policy takes a script's address only from a policy like this one.
    const policy = page.trustedTypes?.createPolicy("vitask-turnstile", {
      createScriptURL: () => API,
    });
    script.src = policy ? policy.createScriptURL(API) : API;
    script.async = true;
    script.onload = () => (page.turnstile ? resolve(page.turnstile) : fail());
    script.onerror = fail;
    document.head.append(script);
  });
  return loading;
}
