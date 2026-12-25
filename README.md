# vitask

A small task list with break timers that keep running on the server when the tab is closed, and an AI coach that
cheers when you finish a task, nudges you to take breaks and writes a short debrief of each focus session.

The name is **Vite** (the build tool) + **vita** (Latin for life) + **task**.

![vitask dashboard: tasks, care timers and a hype toast](docs/screenshots/desktop-dark.png)

## What it does

- **Tasks.** A task list with steps and time estimates.
- **Server-side nudges.** Care timers (hydration, eye rest, your own) run on the server as durable tasks. When one
  fires, the coach writes a short break nudge from the timer's purpose and your progress. Close the tab and the
  timers keep running; come back and the nudges are there.
- **Hype.** Completing a task gets a one-line celebration.
- **Wrap-up.** Ending a session writes a debrief from what actually happened: tasks done, breaks taken, focus time.
- **Activity.** Every model request the coach made, with its tokens, cost and latency.

![agent activity drawer with the turn log](docs/screenshots/activity-drawer.png)

You can use it without an account. A passkey account keeps your workspace across devices; signing up keeps what you
did anonymously.

## Why it is built this way

- **One Durable Object per user.** Each workspace is a `WorkspaceObject` with its own SQLite database: tasks,
  timers, sessions and the coach's durable state live in one place with one writer. There is no shared app
  database to scale or lock. It runs on [celld](https://github.com/denoland/celld), a self-hosted runtime for Cloudflare-style
  Durable Objects ("cells") that keeps state in a bucket you own. The same code runs on Cloudflare Workers.
- **Background work that survives restarts.** Care timers, hype, the session guard and the wrap-up are durable tasks on
  [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable), which checkpoints every step to the
  object's SQLite. Kill the process mid-sleep and the timer still fires.
- **The app works without the model.** When the model fails or the daily budget is spent, the coach uses canned text.
  Tasks, timers and sessions keep working.

## Architecture

```mermaid
flowchart LR
  B["Browser<br/>React SPA"] -- "HTTPS /api/*<br/>WebSocket /api/ws" --> W["Worker<br/>(stateless)"]
  W -- "accounts, sessions,<br/>passkeys" --> D1[("D1<br/>vitask-auth")]
  W -- "idFromName(workspaceId)" --> O
  subgraph O["WorkspaceObject (one per user)"]
    R["CoachRuntime<br/>pi-durable Harness"]
    S[("SQLite<br/>app tables: tasks, care_timers, sessions,<br/>nudges, hypes, turn_log, ...<br/>pi_* tables: tasks, checkpoints, sleeps, ...")]
    R --- S
  end
  R -- "hype, nudges,<br/>wrap-up" --> G["Groq<br/>openai/gpt-oss-120b"]
```

The Worker checks the origin, resolves which workspace the request belongs to (signed-in account or anonymous
cookie), and forwards to that user's object. The object serves the REST API, holds the hibernatable WebSockets, and
runs the coach. Static assets are served by the runtime. Details: [docs/architecture.md](docs/architecture.md).

## Evals

`packages/evals` runs the real coach (same runtime, in-memory pi-durable storage) against golden cases for the texts it
writes: hype, nudges and wrap-ups, including a task title and a timer that try to hijack the message. Each case has
deterministic checks (length, style, no hijack, written by the model rather than canned). A second model grades the
text with a written rubric (pass at 4/5). How it works: [docs/evals.md](docs/evals.md).

## Observability and limits

- **Turn log.** Every model request (nudge, hype, wrap-up) writes a row: trigger, model, input/output and
  cached tokens, cost, latency, outcome. The Activity drawer shows it live; `GET /api/turns` returns it.
- **Budgets.** Each workspace has a daily token budget (`DAILY_TOKEN_BUDGET`, default 200,000, resets at midnight
  UTC). Past it, nudges, hype and wrap-ups use canned text instead of the model.
- **Rate limits.** Auth endpoints use Better Auth's rate limiter stored in D1 (100 requests a minute, 20 for passkey
  routes).
- **Session length.** Sessions end by themselves after 4 hours (`MAX_SESSION_MINUTES`), so timers never run
  unattended.

## Security

- **Prompt injection.** What you typed (task titles, timer instructions) reaches the model as JSON inside
  `<user_data>` blocks with `<` escaped, so a title cannot close the block, and the prompts say it is data. The model
  has no tools: the worst a hijacked prompt can do is a strange message in your own workspace.
- **Same-origin checks.** State-changing requests and WebSocket upgrades must carry the app's own `Origin` (or
  `ALLOWED_ORIGINS`). The anonymous workspace cookie is `HttpOnly`, `SameSite=Lax` and HMAC-signed.
- **Passkeys only.** No passwords, no email. Accounts are Better Auth users in D1 with a passkey; each account owns
  exactly one workspace, and once owned, only that account's session reaches it.

## Tech stack

| Layer    | Technology                                                                    |
| -------- | ----------------------------------------------------------------------------- |
| Runtime  | celld 0.6.3 (self-hosted Durable Objects); also runs on Cloudflare Workers    |
| Server   | Worker + one `WorkspaceObject` (SQLite) per user, TypeScript                  |
| Coach    | pi-durable 1.5.2 (durable tasks), pi-ai 1.5.2 (Groq provider)                 |
| Model    | Groq `openai/gpt-oss-120b`                                                    |
| Accounts | Better Auth 1.7 with the passkey plugin, D1                                   |
| Contract | `packages/protocol`: zod 4 schemas for the domain, HTTP API and WebSocket     |
| Web      | React 19, Vite, Tailwind CSS 4, no router or data library (one reducer store) |
| Tooling  | pnpm workspaces, vite-plus (`vp`, `vpr` = `vp run`) for format, lint, test    |
| Tests    | Vitest (via vite-plus), Playwright e2e with a virtual WebAuthn authenticator  |

## Run it locally

Needs Node 24.11 or newer (24 or 26), the vite-plus CLI (`vp`), [celld 0.6.3](https://github.com/denoland/celld/releases/tag/v0.6.3) and a
[Groq API key](https://console.groq.com/keys) (the free tier works).

```bash
# Linux x86-64; other platforms are on the same release page
mkdir -p ~/.local/bin
curl -fsSL https://github.com/denoland/celld/releases/download/v0.6.3/celld-x86_64-unknown-linux-gnu.gz \
  | gunzip > ~/.local/bin/celld && chmod +x ~/.local/bin/celld
vp install
cp apps/worker/.dev.vars.example apps/worker/.dev.vars              # then set GROQ_API_KEY in it
vpr dev
```

Open http://localhost:5173 (not 127.0.0.1: passkeys are bound to the `localhost` hostname). `vpr dev` starts the
Worker on celld at :8790 and the Vite dev server at :5173, which proxies `/api` and the WebSocket. The first start of
celld can take about a minute. `vpr --filter @vitask/worker dev:wrangler` runs the Worker on `wrangler dev` instead
(apply D1 migrations first with `vpr --filter @vitask/worker db:migrate:local`).

## Tests and CI

```bash
vpr check                                   # format, lint, types
vpr test                                    # unit tests in every package
vpr build                                   # web app into the Worker's assets
vpr eval:faux                               # eval harness on a scripted model, no key
vpr --filter @vitask/worker test:integration   # Worker on celld with the real model
vpr --filter @vitask/web test:e2e           # headless browser e2e, incl. passkey sign-up and sign-in
vpr eval                                    # real eval suite
```

CI (`.github/workflows/ci.yml`) runs check, unit tests, build and the faux eval on every push and PR. With the
`GROQ_API_KEY` secret it also runs the integration test and the e2e on celld. Real-model evals do not run in CI, to save
Groq's free daily quota: run them locally (`vpr eval`).

## Deploy

The quickest way is Docker Compose: one celld node, a local S3 bucket and Caddy for TLS on one machine.

```bash
cp .env.example .env    # domain, GROQ_API_KEY, secrets
docker compose up -d --build
```

[docs/deploy.md](docs/deploy.md) covers it in detail, plus a celld fleet (two nodes behind Caddy, hosted bucket), a
single VPS, and Cloudflare Workers.

## v1 → v2

v1 ([tag `v1-mvp`](https://github.com/VV01T3K/vitask/tree/v1-mvp)) was a 3-day MVP: TanStack Start with SSR, an
ASP.NET Core API with in-memory SQLite, and stateless one-shot Groq calls for hype, nudges and the wrap-up. Timers ran
in the browser and data lived in memory.

v2 keeps the idea and rebuilds what is under it: durable server-side timers, persistent per-user workspaces, passkey
accounts, evals and a turn log. One TypeScript codebase replaces the two-language stack. For a while v2 also had a
coach chat with tools, an approval gate and memory; it was removed because it had outgrown the app.

## Known limitations

- **celld is beta (0.6.3).** It has no secrets mechanism, so the deploy script puts secrets into the deployment's
  vars, which live in the fleet bucket (whose credentials already control everything).
- **Timer lateness after a hard restart.** After `kill -9` of a celld node, a due sleep fires through the 60 s
  recovery heartbeat, not on time: a nudge can be up to about a minute late. It is never lost. On Cloudflare it fires
  on time.
- **Request-hang workaround.** On celld 0.6.3 a request that awaits a promise settled by another request's I/O cannot
  start I/O of its own, so concurrent cold requests each build their own Better Auth instance
  (`apps/worker/src/index.ts`).
- **No client IP on celld.** celld sets no client-IP header, so auth rate limits share one bucket per path unless the
  TLS proxy sets `X-Real-IP` (the deploy guide does).

## License

[MIT](LICENSE)
