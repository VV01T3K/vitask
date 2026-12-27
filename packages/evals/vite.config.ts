import { defineConfig } from "vite-plus";

// Real evals call a model each time, so their runs are never replayed from the task cache.
export default defineConfig({
  run: {
    tasks: {
      eval: { command: "bun src/cli.ts", cache: false },
      "eval:faux": { command: "bun src/cli.ts --faux", cache: false },
      "eval:matrix": { command: "bun src/cli.ts --matrix", cache: false },
    },
  },
  test: { include: ["test/**/*.test.ts"], testTimeout: 60_000 },
});
