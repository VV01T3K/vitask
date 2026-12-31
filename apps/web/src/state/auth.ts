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
  otherTabs.postMessage("workspace");
  window.location.assign("/dashboard");
}

const otherTabs = new BroadcastChannel("vitask");

/** Runs `reload` when another tab signed in or out: what this one shows then belongs to someone else. */
export function onWorkspaceChange(reload: () => void): () => void {
  otherTabs.addEventListener("message", reload);
  return () => otherTabs.removeEventListener("message", reload);
}
