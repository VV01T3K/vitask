// The files in which an agent looks up what this site is and how to get in. They name this deployment's own address, so
// the Worker writes them.
import { PROTOCOL_VERSION } from "@vitask/protocol";

import { AGENT_SCOPE, mcpUrl } from "./auth.ts";
import { TOOLS } from "./tools.ts";

const REPOSITORY = "https://github.com/voitechy/vitask";
export const MCP_VERSION = `${PROTOCOL_VERSION}.0.0`;

const authMd = (app: string) => `# auth.md

How an agent gets access to vitask at ${app}, a task list with care timers and focus sessions.

**In short:** connect to the MCP server at ${mcpUrl(app)}. The user signs in and allows you in their browser. There is no
way in without the user: vitask has no API keys and does not support agentic registration (no \`agent_auth\`, no
\`/agent/identity\`).

If you are an assistant without an MCP client of your own, ask the user to add ${mcpUrl(app)} as an MCP server or custom
connector in their AI app. Do not ask them for a passkey, a cookie or a token.

## Discover

A request to ${mcpUrl(app)} without a token is answered with 401, and \`WWW-Authenticate\` names the protected resource
metadata. That names the authorization server, whose metadata has every endpoint used below.

## Identify your app

- Preferred: a Client ID Metadata Document. Your \`client_id\` is the https address of the document.
- Otherwise: dynamic client registration at the \`registration_endpoint\`, as a public client
  (\`token_endpoint_auth_method\`: \`none\`).

## Get a token

OAuth 2.1 authorization code flow with PKCE (\`S256\`):

- \`resource\`: \`${mcpUrl(app)}\`
- \`scope\`: \`${AGENT_SCOPE}\`, the only one there is; it lets you work in the user's workspace. Add \`offline_access\` for a
  refresh token.

Open the authorization address in the user's browser. They sign in with a passkey, or make an account there, and allow
your app.

## Use the token

Send \`Authorization: Bearer <access_token>\` to ${mcpUrl(app)} only. It works for an hour; then use the refresh token.

## Errors and revocation

- 401: the token is invalid or expired, or the user has disconnected you. Refresh once; if that fails, start over with the
  user.
- The user can disconnect you in vitask at any time, which works at once. To give up access yourself, use the
  \`revocation_endpoint\`.
`;

const llmsTxt = (app: string) => `# vitask

> A task list with care timers, AI cheers and nudges, and a debrief after each focus session.

The site is an app for people, not pages to read. Agents work in a user's workspace through the MCP server at
${mcpUrl(app)}, once the user has allowed them. Its tools:

${Object.entries(TOOLS)
  .map(([name, { description }]) => `- \`${name}\`: ${description}`)
  .join("\n")}

What an agent changes applies at once; the user sees it and can undo changes to tasks and timers.

## Access

- [auth.md](${app}/auth.md): how an agent gets access
- [MCP server card](${app}/mcp/server-card): the MCP server in JSON

## Optional

- [Source and documentation](${REPOSITORY})
`;

/** https://github.com/modelcontextprotocol/ext-server-card */
const CARD_TYPE = "application/mcp-server-card+json";
const serverCard = (app: string) => ({
  $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
  name: `${new URL(app).hostname.split(".").toReversed().join(".")}/vitask`,
  title: "vitask",
  version: MCP_VERSION,
  description: "Manage your tasks, care timers and focus sessions in vitask.",
  websiteUrl: app,
  repository: { url: REPOSITORY, source: "github" },
  remotes: [{ type: "streamable-http", url: mcpUrl(app) }],
});
const catalog = (app: string) => ({
  specVersion: "1.0",
  entries: [
    {
      identifier: `urn:air:${new URL(app).hostname}:mcp:vitask`,
      type: CARD_TYPE,
      url: `${app}/mcp/server-card`,
    },
  ],
});

const json = (value: (app: string) => object) => (app: string) =>
  JSON.stringify(value(app), null, 2);

const FILES = new Map([
  ["/auth.md", { type: "text/markdown; charset=utf-8", write: authMd }],
  ["/llms.txt", { type: "text/plain; charset=utf-8", write: llmsTxt }],
  ["/mcp/server-card", { type: CARD_TYPE, write: json(serverCard) }],
  ["/.well-known/ai-catalog.json", { type: "application/ai-catalog+json", write: json(catalog) }],
]);

export const isAgentFile = (path: string) => FILES.has(path);

/** Public and the same for everyone, so any site may read them. */
export function agentFile(request: Request, appUrl: string): Response | undefined {
  const file = FILES.get(new URL(request.url).pathname);
  if (!file) return undefined;
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET",
    "Cache-Control": "public, max-age=3600",
  };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
  return new Response(request.method === "HEAD" ? null : file.write(appUrl), {
    headers: { ...headers, "Content-Type": file.type },
  });
}
