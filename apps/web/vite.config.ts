import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

/** The Worker the dev server proxies `/api`, the WebSocket and the agents' `/mcp` to (`bun run dev` starts it with Alchemy). */
const api = process.env.VITASK_API ?? "http://127.0.0.1:8790";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: Number(process.env.VITASK_WEB_PORT ?? 5173),
    strictPort: true,
    proxy: {
      // Transparent: Host and Origin stay the dev server's, so to the Worker the browser is same-origin, as in
      // production, and passkeys and auth callbacks use http://localhost:5173 (the default BETTER_AUTH_URL).
      "/api": { target: api, ws: true },
      "/mcp": api,
      "/.well-known": api,
      "/auth.md": api,
      "/llms.txt": api,
    },
  },
  // The Worker serves this directory as its static assets (apps/worker/alchemy.run.ts).
  build: { outDir: "../worker/public", emptyOutDir: true },
  test: { include: ["test/**/*.test.ts"], environment: "node" },
  // Drives a real server, so it always runs.
  run: { tasks: { "test:e2e": { command: "bun scripts/e2e.mjs", cache: false } } },
});
