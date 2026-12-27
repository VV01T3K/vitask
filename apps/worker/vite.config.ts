import { defineConfig } from "vite-plus";

export default defineConfig({
  // migrations/*.sql as text, as Alchemy and Bun bundle them for the Worker.
  plugins: [
    {
      name: "sql-as-text",
      transform: (code, id) =>
        id.endsWith(".sql") ? { code: `export default ${JSON.stringify(code)};`, map: null } : null,
    },
  ],
  // These run servers or change a deployment, so they are never cached.
  run: {
    tasks: {
      deploy: {
        command:
          "vpr --filter @vitask/web build && bun run alchemy deploy --stage production --env-file .env.production",
        cache: false,
      },
      "db:schema": { command: "bun scripts/auth-schema.mjs", cache: false },
      "test:integration": { command: "bun scripts/integration.mjs alchemy", cache: false },
      "test:integration:container": {
        command: "bun scripts/integration.mjs container",
        cache: false,
      },
    },
  },
  test: { include: ["test/**/*.test.ts"], testTimeout: 20_000 },
});
