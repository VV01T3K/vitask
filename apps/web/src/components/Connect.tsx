// The two pages an agent's app sends the user to (see `mcp` in the Worker's auth.ts): sign in, then allow the agent.
import { Check, KeyRound, Loader2, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { linkHandler } from "../lib/router.ts";
import { authClient } from "../state/auth.ts";
import { MenuButton } from "./AccountMenu.tsx";
import { Header } from "./Header.tsx";
import { ErrorText } from "./ui.tsx";

type Answer = { error: { message?: string } | null };

/** Runs one request at a time. One that works ends with the browser leaving the page, so it stays busy. */
function useRequest<Kind extends string>() {
  const [busy, setBusy] = useState<Kind | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function run(kind: Kind, request: () => Promise<Answer>, after?: () => void) {
    setBusy(kind);
    setError(null);
    const answer = await request().catch(() => ({
      error: { message: "Could not reach the server. Try again." },
    }));
    if (!answer.error) return after?.();
    setError(answer.error.message || "That did not work. Try again.");
    setBusy(null);
  }
  return { busy, error, run };
}

function Page({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex min-h-full flex-col">
      <Header />
      <div className="vitask-surface font-vitask-body text-vitask-text-primary flex-1 px-4 py-12 sm:py-20">
        <main className="bg-vitask-surface border-vitask-border-bright mx-auto flex w-full max-w-[420px] flex-col gap-4 rounded-lg border p-6">
          <h1 className="font-vitask-mono text-base font-medium tracking-[-0.01em] [overflow-wrap:anywhere]">
            {title}
          </h1>
          {children}
        </main>
      </div>
    </div>
  );
}

function Text({ children }: { children: ReactNode }) {
  return (
    <p className="text-vitask-text-secondary text-[13px] leading-relaxed [overflow-wrap:anywhere]">
      {children}
    </p>
  );
}

const request = () => new URLSearchParams(window.location.search);

function NoRequest() {
  return (
    <Page title="Nothing to allow here">
      <Text>
        This page opens from your AI app when it connects to vitask. You find the address to give it
        in your{" "}
        <a
          className="text-vitask-accent underline underline-offset-2"
          href="/dashboard"
          onClick={linkHandler("/dashboard")}
        >
          workspace
        </a>
        , under Agents.
      </Text>
    </Page>
  );
}

export function ConnectSignIn() {
  const { busy, error, run } = useRequest<"sign-in" | "create">();
  if (!request().has("client_id")) return <NoRequest />;
  return (
    <Page title="Sign in to connect your agent">
      <Text>
        An agent works in the workspace of your account, so vitask needs to know you first.
      </Text>
      {error ? <ErrorText>{error}</ErrorText> : null}
      <MenuButton
        busy={busy === "sign-in"}
        disabled={busy !== null}
        icon={<KeyRound aria-hidden="true" size={14} />}
        onClick={() => void run("sign-in", () => authClient.signIn.passkey())}
        variant="primary"
      >
        Sign in with a passkey
      </MenuButton>
      <div className="border-vitask-border flex flex-col gap-2 border-t pt-4">
        <Text>No account yet? The tasks and timers in this browser come with you.</Text>
        <MenuButton
          busy={busy === "create"}
          disabled={busy !== null}
          icon={<KeyRound aria-hidden="true" size={14} />}
          onClick={() =>
            void run("create", () =>
              authClient.passkey.addPasskey({ name: "vitask", createSession: true }),
            )
          }
        >
          Create account with a passkey
        </MenuButton>
      </div>
    </Page>
  );
}

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Where the answer goes. Unlike the name, which the app chose itself, this says who is really asking. */
function destination(redirectUri: string | null): string | null {
  if (!redirectUri || !URL.canParse(redirectUri)) return null;
  const { protocol, hostname } = new URL(redirectUri);
  if (LOCAL.has(hostname)) return "an app on this computer";
  return protocol === "https:" ? hostname : `the app that opens ${protocol} links`;
}

export function Connect() {
  const query = request();
  const clientId = query.get("client_id");
  const { busy, error, run } = useRequest<"allow" | "cancel">();
  const [name, setName] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [answered, setAnswered] = useState(false);

  useEffect(() => {
    if (!clientId) return;
    void authClient.oauth2
      .publicClient({ query: { client_id: clientId } })
      .then(({ data, error: refused }) => {
        if (refused) setFailure("This request is no longer valid. Connect again from your AI app.");
        else setName(data.client_name?.trim().slice(0, 60) || "An agent");
      })
      .catch(() => setFailure("Could not reach the server. Reload the page to try again."));
  }, [clientId]);

  if (!clientId) return <NoRequest />;
  if (failure)
    return (
      <Page title="Connect an agent">
        <ErrorText>{failure}</ErrorText>
      </Page>
    );
  if (!name)
    return (
      <Page title="Connect an agent">
        <Loader2
          aria-label="Loading"
          className="text-vitask-text-tertiary animate-spin"
          size={16}
        />
      </Page>
    );
  if (answered)
    return (
      <Page title="Done">
        <Text>You can close this page and go back to {name}.</Text>
      </Page>
    );

  const to = destination(query.get("redirect_uri"));
  const answer = (accept: boolean) =>
    void run(
      accept ? "allow" : "cancel",
      () => authClient.oauth2.consent({ accept }),
      () => setAnswered(true),
    );
  return (
    <Page title={`Let ${name} into your workspace?`}>
      <Text>
        It can see your tasks, timers and focus sessions, add, change and delete tasks and timers,
        and start and end sessions. What it does shows up at once, tasks and timers with an Undo,
        and you can disconnect it at any time under Agents.
      </Text>
      {to ? (
        <Text>
          The name is what the app calls itself. Access goes to{" "}
          <strong className="text-vitask-text-primary font-medium">{to}</strong>; only allow it if
          you started this there.
        </Text>
      ) : null}
      {error ? <ErrorText>{error}</ErrorText> : null}
      <MenuButton
        busy={busy === "allow"}
        disabled={busy !== null}
        icon={<Check aria-hidden="true" size={14} />}
        onClick={() => answer(true)}
        variant="primary"
      >
        Allow
      </MenuButton>
      <MenuButton
        busy={busy === "cancel"}
        disabled={busy !== null}
        icon={<X aria-hidden="true" size={14} />}
        onClick={() => answer(false)}
      >
        Cancel
      </MenuButton>
    </Page>
  );
}
