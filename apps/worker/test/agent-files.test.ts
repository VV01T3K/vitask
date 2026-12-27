import { describe, expect, it } from "vite-plus/test";

import { agentFile } from "../src/agent-files.ts";
import { TOOLS } from "../src/tools.ts";

const APP = "https://tasks.example.com";
const get = async (path: string, method = "GET") => {
  const response = agentFile(new Request(`https://internal.test${path}`, { method }), APP)!;
  return { response, text: await response.text() };
};

describe("the files for agents", () => {
  it("tell how to get in at this deployment's own address", async () => {
    const { response, text } = await get("/auth.md");
    expect(response.headers.get("Content-Type")).toContain("text/markdown");
    expect(text).toMatch(/^# auth\.md\n/);
    expect(text).toContain(`${APP}/mcp`);
    expect(text).not.toContain("internal.test");
  });

  it("list every tool", async () => {
    const { text } = await get("/llms.txt");
    for (const name of Object.keys(TOOLS)) expect(text).toContain(`\`${name}\``);
  });

  it("lead from the site's catalog to the server card to the MCP server", async () => {
    const [entry] = JSON.parse((await get("/.well-known/ai-catalog.json")).text).entries;
    expect(entry.identifier).toBe("urn:air:tasks.example.com:mcp:vitask");
    const { response, text } = await get(new URL(entry.url).pathname);
    expect(response.headers.get("Content-Type")).toBe(entry.type);
    const card = JSON.parse(text);
    expect(card.name).toBe("com.example.tasks/vitask");
    expect(card.description.length).toBeLessThanOrEqual(100);
    expect(card.remotes).toEqual([{ type: "streamable-http", url: `${APP}/mcp` }]);
  });

  it("are read-only, for any site", async () => {
    const { response } = await get("/mcp/server-card", "OPTIONS");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect((await get("/auth.md", "POST")).response.status).toBe(405);
    expect(agentFile(new Request(`${APP}/mcp`), APP)).toBeUndefined();
  });
});
