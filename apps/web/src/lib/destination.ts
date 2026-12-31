const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Where an agent's app receives access. Unlike its name, which it chose itself, this says who is really asking. */
export function destination(redirectUri: string | null): string | null {
  if (!redirectUri || !URL.canParse(redirectUri)) return null;
  const { protocol, hostname } = new URL(redirectUri);
  if (LOCAL.has(hostname)) return "an app on this computer";
  return protocol === "https:" ? hostname : `the app that opens ${protocol} links`;
}
