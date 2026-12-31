// The MCP server at /mcp: the user's own agent (Claude, ChatGPT, Cursor...) works in their workspace. The protocol and
// the sign-in check run here; each tool call goes to the workspace object.
import { requireMcpAuth } from "@better-auth/mcp";
import { createResourceServerChallenge } from "@better-auth/oauth-provider";
import {
  createMcpHandler,
  McpServer,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import { STRICT } from "@vitask/protocol";
import { APIError } from "better-auth/api";
import * as Schema from "effect/Schema";

import { MCP_VERSION } from "./agent-files.ts";
import { connectedAgent } from "./agents.ts";
import { AGENT_SCOPE, type Auth, mcpUrl } from "./auth.ts";
import { type ToolName, TOOLS } from "./tools.ts";
import type { WorkspaceObject } from "./workspace-object.ts";

const INSTRUCTIONS = `vitask is the user's task list with care timers and focus sessions.
Call get_workspace before changing anything. Your changes are applied at once; the user sees each one with your name and can undo it. Keep task titles short and concrete, and only add what the user asked for.`;

/** An input as the SDK wants it. Effect's own `toStandardJSONSchemaV1` cannot say that other fields are refused. */
function standard(input: Schema.ConstraintDecoder<unknown>): StandardSchemaWithJSON {
  const json = Schema.toJsonSchemaDocument(input, STRICT).schema;
  return {
    "~standard": {
      ...Schema.toStandardSchemaV1(input, { parseOptions: STRICT })["~standard"],
      jsonSchema: { input: () => json, output: () => json },
    },
  };
}

const inputs = Object.fromEntries(
  Object.entries(TOOLS).map(([name, { input }]) => [name, standard(input)]),
) as Record<ToolName, StandardSchemaWithJSON>;

function serverFor(
  workspace: DurableObjectStub<WorkspaceObject>,
  agentName: string,
  visitor: string | undefined,
): McpServer {
  const server = new McpServer(
    { name: "vitask", title: "vitask", version: MCP_VERSION },
    { instructions: INSTRUCTIONS },
  );
  for (const [name, tool] of Object.entries(TOOLS) as [ToolName, (typeof TOOLS)[ToolName]][])
    server.registerTool(
      name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: inputs[name],
        annotations: {
          readOnlyHint: tool.readOnly ?? false,
          destructiveHint: tool.destructive ?? false,
          openWorldHint: false,
        },
      },
      async (input) => {
        const { ok, answer } = await workspace.runTool(agentName, name, input, visitor);
        return { content: [{ type: "text", text: answer }], isError: !ok };
      },
    );
  return server;
}

/**
 * Answers one MCP request. Nothing is kept between requests, for clients of the 2026-07-28 protocol and of the older
 * ones, so it does not matter that isolates and workspace objects come and go.
 */
export function handleMcp(
  request: Request,
  auth: Auth,
  appUrl: string,
  workspaces: DurableObjectNamespace<WorkspaceObject>,
  visitor: string | undefined,
): Promise<Response> {
  const resource = mcpUrl(appUrl);
  return requireMcpAuth(
    auth,
    async (authorized, { sub, azp }) => {
      // The token is good for up to an hour, but the user may have disconnected the agent since.
      const agent = await connectedAgent(auth, String(sub), String(azp));
      if (!agent) return signInAgain(resource);
      const workspace = workspaces.getByName(agent.workspaceId);
      return createMcpHandler(() => serverFor(workspace, agent.name, visitor)).fetch(authorized);
    },
    { resource, requiredScopes: [AGENT_SCOPE] },
  )(request);
}

/** What `requireMcpAuth` answers to a bad token: it makes the agent's app start over with the sign-in. */
function signInAgain(resource: string): Response {
  const error = new APIError("UNAUTHORIZED", { message: "The user disconnected this agent." });
  const challenge = createResourceServerChallenge(error, resource, {
    challengeScopes: [AGENT_SCOPE],
  });
  if (!challenge) throw error;
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32_000, message: challenge.message }, id: null },
    { status: challenge.statusCode, headers: challenge.headers },
  );
}
