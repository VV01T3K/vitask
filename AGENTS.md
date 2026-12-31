## Development

Use Bun for everything, through the root scripts: `bun run <script>`. No Node, and Bun's own formatter, linter, type checker
and test runner (`bun:test`); their settings are in the root `bunfig.toml`. Only the web build uses Vite.

Never change staged state

Layout: `apps/web` (Vite + React SPA), `apps/worker` (Cloudflare Worker with one Durable Object per user, and its
infrastructure in `alchemy.run.ts`), `packages/protocol` (Effect Schema contract: domain, HTTP API, WebSocket messages),
`packages/coach` (the AI coach as Effect services, on any SQLite), `packages/evals`. The web app builds into
`apps/worker/public/`, which the Worker serves as static assets.

Docs: `README.md` (overview), `docs/architecture.md` (request flow, the agent's jobs, data model, WebSocket protocol,
configuration, decisions), `docs/deploy.md` (Cloudflare, Docker Compose), `docs/evals.md` (eval harness, judge, adding a
case, latest numbers). Keep them in step with the code.

Setup: copy `apps/worker/.env.example` to `apps/worker/.env` and set `GROQ_API_KEY`.

Only `apps/worker/alchemy.run.ts` may import Alchemy: `src/` has to stay a plain Worker, because the container runs it on
workerd alone. A new binding or setting goes in `src/env.ts`, `alchemy.run.ts` and `deploy/wrangler.jsonc`.
Alchemy runs on Bun, set up in `apps/worker/bunfig.toml`: call it as `bun run alchemy ...` from
`apps/worker`.

Work the coach owes the user is a row in its database (`packages/coach/src/coach.ts`): save a job's result in the same
transaction that makes it no longer due, and give new kinds of jobs a line in `Store.nextDue`.

Accounts (`apps/worker/src/auth.ts`, `identity.ts`): Better Auth 1.7 with passkeys only, users and sessions in the
D1 database (binding `DB`). Visitors start anonymous: a signed `vitask_ws` cookie names their
`WorkspaceObject`, no account needed. A user row carries `workspaceId`, the object it owns; signing up adopts the
visitor's anonymous workspace (user-create hook), and once owned, only that account's session reaches it. Signing in
from an anonymous browser opens the account's workspace and leaves the anonymous one alone (no merge). Open the app at
http://localhost:5173 in development: passkeys are bound to `BETTER_AUTH_URL`'s hostname, so 127.0.0.1 does not work.

Users' own agents connect to `/mcp` (`apps/worker/src/mcp.ts`; tools in `tools.ts`, run by the workspace object; sign-in by
Better Auth's `mcp` plugin, with the web app's `/connect` pages). A coach method that changes something must `note()` it
in its transaction with the rows before and after, or the user cannot see and undo what an agent did.

- D1 schema: `apps/worker/migrations/NNNN_*.sql`. After changing the auth options,
  `bun run db:schema` prints the full Better Auth schema to diff against;
  `test/migrations.test.ts` fails while the files and the options disagree. Alchemy applies the files; in the
  container the Worker does (`src/d1-migrations.ts`, which lists them).
- Deploy (details in `docs/deploy.md`): `bun run deploy` to Cloudflare, needs a login and
  `apps/worker/.env.production` (from `.env.example`). On one machine: `cp .env.example .env`, fill it in, `docker compose up -d --build`
  (workerd, Caddy; `compose.yaml`). Use your own project name (`-p`) and ports on this machine.

- Check everything (format, lint, types; settings live in the root `bunfig.toml`):

```bash
bun run check
```

- Try to fix everything:

```bash
bun run fix
```

- Build (the web app into the Worker's assets):

```bash
bun run build
```

- Run the development servers (Worker on `alchemy dev` at :8790, web dev server at :5173 proxying `/api` and the WebSocket,
  keeping the browser's Host and Origin):

```bash
bun run dev
```

- Unit tests (one file: `bun test <path>`, from the root):

```bash
bun run test
```

- Integration test of the Worker (kills and restarts the server; the first form needs `bun run build` before it, the second
  Docker), and the browser end-to-end test (headless Playwright, screenshots to `apps/web/test-results/` or
  `E2E_SCREENSHOTS`; it signs up, out and in with a passkey on a CDP virtual authenticator, and connects a real MCP client). None needs a key; with
  `GROQ_API_KEY` set the browser test uses the real model:

```bash
bun run test:integration
bun run test:integration:container
bun run test:e2e
bun --env-file=apps/worker/.env run test:e2e          # with the real model
E2E_BASE_URL=https://localhost:8443 bun run test:e2e  # against a running deployment, real model only
```

- Coach evals (`packages/evals`): the real coach on an in-memory database against a golden dataset, with
  deterministic checks and an LLM judge for text quality. Reports go to `packages/evals/reports/` (git-ignored except
  `baseline.*`). Real runs read `GROQ_API_KEY` and the judge's
  `OPENROUTER_API_KEY` from the env or `apps/worker/.env`; the sixteen short cases use several
  thousand tokens of the free Groq tier's 200k a day (quota refusals are reported as errors, not failures).
  `eval:faux` needs no key and runs in CI.

```bash
bun run eval --check-judge                          # is the judge any good? against src/graded.json
bun run eval:faux                                   # scripted faux model, no key
bun run eval                                        # production model (openai/gpt-oss-120b)
bun run eval:matrix                                 # gpt-oss-120b, gpt-oss-20b, qwen3.8-27b side by side
bun run eval --cases hype-injected,wrapup-grounded  # also --category, --limit, --model, --judge, --budget,
                                                    # --concurrency, --min-pass-rate, --name, --out (see --help)
```

- CI (`.github/workflows/ci.yml`): check, unit tests, build, `eval:faux`, both integration tests and the web e2e on every
  PR and every push to `main`. It has no key and never asks a real model: run the evals, and the browser test with the
  real model, locally.

## Skill Loading

Before substantial work:

- Skill check: run `npx @tanstack/intent@latest list`, or use skills already listed in context.
- Skill guidance: if one local skill clearly matches the task, run `npx @tanstack/intent@latest load <package>#<skill>` and follow the returned `SKILL.md`.
- Monorepos: when working across packages, run the skill check from the workspace root and prefer the local skill for the package being changed.
- Multiple matches: prefer the most specific local skill for the package or concern you are changing; load additional skills only when the task spans multiple packages or concerns.

No installed package ships intent skills at the moment, so there are no mappings. Add them here when one does.

<!-- intent-skills:end -->
