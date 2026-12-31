// A user's own agent for the browser test: the official MCP client, which signs in like Claude or Cursor does. It
// hands the user a link to open and waits for the browser to come back to a port of its own.
import { once } from "node:events";
import { createServer } from "node:http";

import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";

/** Connects to the MCP server at `url`. `allow` gets the link and does the user's part in a browser. */
export async function connectAgent(name, url, allow) {
  const callback = createServer().listen(0, "127.0.0.1");
  await once(callback, "listening");
  const redirectUrl = `http://127.0.0.1:${callback.address().port}/callback`;
  const saved = {};
  const authProvider = {
    redirectUrl,
    clientMetadata: {
      client_name: name,
      redirect_uris: [redirectUrl],
      token_endpoint_auth_method: "none",
    },
    clientInformation: () => saved.registration,
    saveClientInformation: (registration) => void (saved.registration = registration),
    tokens: () => saved.tokens,
    saveTokens: (tokens) => void (saved.tokens = tokens),
    codeVerifier: () => saved.verifier,
    saveCodeVerifier: (verifier) => void (saved.verifier = verifier),
    redirectToAuthorization: (link) => void (saved.link = link),
  };
  const open = async () => {
    const transport = new StreamableHTTPClientTransport(new URL(url), { authProvider });
    const client = new Client({ name, version: "1" });
    const signIn = await client.connect(transport).then(
      () => false,
      (error) => {
        if (error instanceof UnauthorizedError) return true;
        throw error;
      },
    );
    return { client, transport, signIn };
  };
  try {
    const { transport } = await open();
    const back = once(callback, "request");
    await allow(saved.link.href);
    const [request, response] = await back;
    // With an icon, or the browser asks for one once this server is gone.
    response.setHeader("content-type", "text/html");
    response.end('<link rel="icon" href="data:,">You can close this page.');
    await transport.finishAuth(new URL(request.url, redirectUrl).searchParams);
    return { client: (await open()).client, open };
  } finally {
    callback.close();
    callback.closeAllConnections();
  }
}
