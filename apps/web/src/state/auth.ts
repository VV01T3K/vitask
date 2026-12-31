import { oauthProviderClient } from "@better-auth/oauth-provider/client";
import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/react";

/**
 * Better Auth on the Worker (`/api/auth`): passkeys, and letting agents in. The session lives in httpOnly cookies.
 *
 * On the pages under `/connect` the agent's request is in the address; the plugin sends it along with a sign-in or an
 * answer, and the client then goes where the server says.
 */
export const authClient = createAuthClient({
  baseURL: window.location.origin,
  basePath: "/api/auth",
  plugins: [passkeyClient(), oauthProviderClient()],
});

/**
 * Which workspace the app shows depends on who is signed in, so after signing in or out the page starts over: the
 * snapshot and the WebSocket then belong to the new workspace.
 */
export function reloadWorkspace(): void {
  tellOtherTabs();
  window.location.assign("/dashboard");
}

/** Has the other tabs start over too. */
export const tellOtherTabs = () => otherTabs.postMessage("workspace");

const LOST = "vitask:workspace-lost";

/** Starts over because the browser's cookies lead to another workspace than the page shows; `takeLostNotice` says so. */
export function reloadLostWorkspace(): void {
  sessionStorage.setItem(LOST, "yes");
  window.location.reload();
}

/** What to tell the user after `reloadLostWorkspace`, once. */
export function takeLostNotice(): string | null {
  if (sessionStorage.getItem(LOST) === null) return null;
  sessionStorage.removeItem(LOST);
  return "Your sign-in changed, so this page was reloaded. Check whether your last change was saved.";
}

const otherTabs = new BroadcastChannel("vitask");

/** Runs `reload` when another tab signed in or out: what this one shows then belongs to someone else. */
export function onWorkspaceChange(reload: () => void): () => void {
  otherTabs.addEventListener("message", reload);
  return () => otherTabs.removeEventListener("message", reload);
}
