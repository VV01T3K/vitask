# vitask

A task list with an AI coach. Paste messy notes and it makes sorted tasks of them, it finds something to do when you have 15
minutes, and it reminds you to take breaks. The timers and the coach run on the server, so they go on when the tab is
closed.

![vitask dashboard: tasks sorted into now, soon and someday, care timers and a cheer for a finished task](docs/screenshots/desktop-dark.png)

## What it does

**Getting organized**

- **Notes to tasks.** Paste a ramble, an email or a meeting's notes: the coach makes tasks of it, with the details and the
  steps. One click undoes it all.
- **Now, soon, someday.** The coach sorts each new task by when to do it, and finds the day it names: "pay the rent on
  Friday" moves to the top on Thursday. You can move a task yourself, and that stays.
- **Task sizes.** It suggests how long a task takes; one click makes that the estimate. When it is not sure, it says nothing.
- **First steps.** When a task is too big or vague to just start, such as "Thesis", it offers a few small steps.

![messy notes in the text field, ready to become tasks](docs/screenshots/notes.png)

**Getting things done**

- **"I have 15 minutes."** Say how much time you have, and get the most urgent task that fits in it.
- **Focus sessions.** When one starts and a task clearly stands out, the coach points to it. Finishing a task gets a one-line
  cheer, and the session ends with a debrief of what actually happened: tasks done, breaks taken, focus time.
- **Breaks.** Care timers (hydration, eye rest, your own) run on the server. When one fires, the coach writes a short nudge
  from the timer's purpose and your progress. If you were away, the latest one waits for you, without a sound.
- **Installable.** Add it to your desktop or phone from the browser. While it is open in the background, breaks show as system
  notifications.

**Working with your own AI**

- **Bring your own agent.** Connect Claude, ChatGPT, Cursor or any other MCP client: give it the address, sign in with
  your passkey, allow it. It can then manage your tasks, timers and sessions. Agents find their way by themselves:
  `/auth.md` tells them how to get access, `/llms.txt` what the site is.
- **You stay in control.** You see each change as it happens, can undo what an agent did to tasks and timers, and disconnect it
  at any time. The coach warns you about a change that may lose something important, or that asks for money or a secret.
- **Activity.** Every model request the coach made, with its tokens, cost and latency.

![the agents drawer: a connected agent and what it did, with undo](docs/screenshots/agents.png)

![AI activity drawer with the turn log](docs/screenshots/activity-drawer.png)

Sizes, sorting, first steps, the task to start with and the warnings need a decision model (see below). Without one, the rest
works.

You can use it without an account. A passkey account keeps your workspace across devices; signing up keeps what you
did anonymously. A workspace without an account is deleted when nobody has used it for 90 days.

The name is **Vite** (the build tool) + **vita** (Latin for life) + **task**.

## Why it is built this way

- **Two kinds of models.** A language model, such as Gemma 4 or gpt-oss-120b, writes: the cheers, the debriefs, the tasks from
  your notes. A small decision model, Cloudflare's Clef 2, judges: how long, how urgent, is this risky? It answers typed
  questions with a confidence and writes nothing, so there is no text to parse, and the coach can stay silent when it is not
  sure. Most of its answers take a fraction of a second.
- **No model where none is needed.** "I have 15 minutes" picks from sizes and sorting that are already there. A task moves to
  "now" because its day comes near, not because a model is asked again.
- **One agent per user.** Each workspace is a Cloudflare Durable Object with its own SQLite database and its own alarm:
  tasks, timers, sessions and the coach live in one place with one writer. There is no shared app database to scale or
  lock.
- **Background work that survives restarts.** The database is the coach's to-do list: a celebration without a text, a
  timer whose time has come, a session to wrap up. One alarm wakes the coach to do what is due, and each result is saved
  in the same transaction that ticks it off. Kill the server in the middle of a model call and the text still arrives,
  once.
- **Runs on Cloudflare or at home.** [Alchemy](https://alchemy.run) deploys it to Cloudflare and runs it locally. The Worker
  itself knows nothing about Alchemy, so the same bundle also runs in Cloudflare's open-source `workerd`, in one container.
- **The app works without the model.** When the model fails or the daily budget is spent, the coach uses canned text, and
  every line of your notes becomes a task. Tasks, timers and sessions keep working.

## Architecture

```mermaid
flowchart LR
  B["Browser<br/>React SPA"] -- "HTTPS /api/*<br/>WebSocket /api/ws" --> W["Worker<br/>(stateless)"]
  M["The user's own agent<br/>(Claude, ChatGPT, Cursor...)"] -- "MCP /mcp" --> W
  W -- "accounts, sessions,<br/>passkeys" --> D1[("D1")]
  W -- "one object per workspace" --> O
  subgraph O["WorkspaceObject (one per user)"]
    R["Coach<br/>(Effect services)"]
    S[("SQLite<br/>tasks, timers, sessions,<br/>nudges, hypes, turns,<br/>changes")]
    A(["Alarm"])
    R --- S
    A -- "wakes" --> R
  end
  R -- "cheers, nudges, debriefs,<br/>notes to tasks" --> G["Language model<br/>(any OpenAI-compatible API)"]
  R -- "size, urgency, risk" --> C["Decision model<br/>(Clef 2)"]
```

The Worker checks the origin, resolves which workspace the request belongs to (signed-in account or anonymous
cookie), and forwards to that user's object. The object serves the REST API, holds the hibernatable WebSockets, and
runs the coach. Static assets are served by the runtime. Details: [docs/architecture.md](docs/architecture.md).

## Evals

`packages/evals` runs the real coach (same code, in-memory database) against golden cases for the texts it
writes: hype, nudges and wrap-ups, including a task title and a timer that try to hijack the message. Each case has
deterministic checks (length, style, no hijack, written by the model rather than canned). Then a judge,
Gemini Decision 2, answers four yes-or-no questions about the text.

The judge was tested too, on 36 messages that three other models had graded and agreed on: it caught 15 of the 18 bad ones and
passed all 18 good ones, on every run. The one it replaced caught 11. How it works: [docs/evals.md](docs/evals.md).

## Observability and limits

- **Turn log.** Every model request writes a row: trigger, model, input/output and
  cached tokens, cost, latency, outcome. The Activity drawer shows it live; `GET /api/turns` returns it.
- **Budgets.** Each workspace has a daily token budget (`DAILY_TOKEN_BUDGET`, default 40,000) and all of them share one
  (`SHARED_DAILY_TOKEN_BUDGET`, default 200,000), so visitors cannot run up the model's bill. One address gets at most 60,000 of those
  (`ADDRESS_DAILY_TOKEN_BUDGET`), however many workspaces it opens, so one bot cannot use up everyone's. A request reserves the most
  it may cost before it is sent. Budgets reset at midnight UTC.
- **Human check.** With the keys of a free Cloudflare Turnstile widget, the coach uses AI only for visitors who pass its
  check, usually without a click. It is off without keys.
- **Rate limits.** An address can open 20 new workspaces and 20 accounts an hour; a workspace takes 300 requests a minute
  and 30 live connections. Other auth endpoints use Better Auth's rate limiter in D1 (100 requests a minute, 20 for
  passkey routes, and 20 agent apps registering an hour).
- **Session length.** Sessions end by themselves after 4 hours (`MAX_SESSION_MINUTES`), so timers never run
  unattended.

## Security

- **Prompt injection.** What you typed (task titles, timer instructions) reaches the model as JSON inside
  `<user_data>` blocks with `<` escaped, so a title cannot close the block, and the prompts say it is data. The model
  has no tools: the worst a hijacked prompt can do is a strange message, or strange tasks from notes you pasted, in your own
  workspace. Those tasks go with one undo.
- **Same-origin checks.** State-changing requests and WebSocket upgrades must carry the app's own `Origin` (or
  `ALLOWED_ORIGINS`). The anonymous workspace cookie is `HttpOnly`, `SameSite=Lax` and HMAC-signed.
- **Browser rules.** A Content-Security-Policy allows only scripts of the app and of Turnstile, and no framing, for the web app
  (`apps/web/public/_headers`) and the API alike. Personal answers are never cached.
- **Agents.** They sign in over OAuth 2.1 and only reach the workspace of the user who allowed them. Each request checks
  that the user has not disconnected them since. What they change is logged; changes to tasks and timers can be undone.
- **Passkeys only.** No passwords, no email. Accounts are Better Auth users in D1 with a passkey; each account owns
  exactly one workspace, and once owned, only that account's session reaches it.

## Tech stack

| Layer    | Technology                                                                    |
| -------- | ----------------------------------------------------------------------------- |
| Runtime  | Cloudflare Workers and Durable Objects; or `workerd` in Docker                |
| Infra    | Alchemy v2: `alchemy dev` locally, `alchemy deploy` to Cloudflare             |
| Server   | Effect 4: `HttpApi`, SQL, config; one `WorkspaceObject` (SQLite) per user     |
| Coach    | Effect services on a Durable Object alarm; TanStack AI for the model          |
| Models   | Groq `openai/gpt-oss-120b` or any list of OpenAI-compatible ones; Clef 2      |
| Accounts | Better Auth 1.7 with the passkey plugin, D1                                   |
| Agents   | MCP TypeScript SDK 2; Better Auth as the OAuth 2.1 provider                   |
| Contract | `packages/protocol`: Effect Schema for the domain, HTTP API and WebSocket     |
| Web      | React 19, Vite, Tailwind CSS 4, no router or data library (one reducer store) |
| Tooling  | Bun: packages, scripts, format, lint, types, Worker bundle                    |
| Tests    | `bun test`, Playwright e2e with a virtual WebAuthn authenticator              |

## Run it locally

Needs [Bun](https://bun.com) 1.5 and a [Groq API key](https://console.groq.com/keys) (the free tier works). No Node and no
Cloudflare account.

```bash
bun install
cp apps/worker/.env.example apps/worker/.env  # then set GROQ_API_KEY in it
bun run dev
```

With only that key you get the texts and notes to tasks. For sizes, sorting, first steps and warnings, also set `AI_DECIDER`;
`apps/worker/.env.example` has a line for Cloudflare's Clef 2.

Open http://localhost:5173 (not 127.0.0.1: passkeys are bound to the `localhost` hostname). `bun run dev` starts the
Worker with Alchemy at :8790 and the Vite dev server at :5173, which proxies `/api`, `/mcp` and the WebSocket.

An agent on the same computer can connect to it too, for example Claude Code:

```bash
claude mcp add --transport http vitask http://localhost:5173/mcp    # then /mcp in Claude Code to sign in
```

## Tests and CI

```bash
bun run check                       # format, lint, types
bun run test                        # unit tests in every package
bun run build                       # web app into the Worker's assets
bun run eval:faux                   # eval harness on a scripted model, no key
bun run test:integration            # the Worker on `alchemy dev`, killed and restarted
bun run test:integration:container  # the same checks in the self-hosting container (Docker)
bun run test:e2e                    # headless browser e2e, incl. passkeys and an agent
bun run eval                        # real eval suite, needs Groq and OpenRouter keys
```

None of the tests needs a key: a stand-in answers the coach. CI (`.github/workflows/ci.yml`) runs all but the evals on
every PR and every push to `main`, and has no key. What asks a real model runs locally, with `GROQ_API_KEY` in
`apps/worker/.env`: `bun run eval`, and the browser test as `bun --env-file=apps/worker/.env run test:e2e`.

## Deploy

To Cloudflare, with the public address and the Groq key in `apps/worker/.env.production`:

```bash
bun run deploy
```

On your own machine, with Caddy for TLS:

```bash
cp .env.example .env    # domain, GROQ_API_KEY, secrets
docker compose up -d --build
```

Details: [docs/deploy.md](docs/deploy.md).

## v1 → v2

v1 ([tag `v1-mvp`](https://github.com/voitechy/vitask/tree/v1-mvp)) was a 3-day MVP: TanStack Start with SSR, an
ASP.NET Core API with in-memory SQLite, and stateless one-shot Groq calls for hype, nudges and the wrap-up. Timers ran
in the browser and data lived in memory.

v2 keeps the idea and rebuilds what is under it: durable server-side timers, persistent per-user workspaces, passkey
accounts, evals and a turn log. One TypeScript codebase replaces the two-language stack. For a while v2 also had a
coach chat with tools, an approval gate and memory; it was removed because it had outgrown the app. The backend then moved
from celld and pi-durable to Effect on Cloudflare's own runtime.

## Known limitations

- **Not deployed to Cloudflare yet.** The same stack is tested locally, on `alchemy dev` and in the container.
- **Agents in the cloud need a public address.** ChatGPT or Claude on the web cannot reach a vitask on localhost; apps on
  the same computer can.
- **Beta tools.** Alchemy v2 is in beta, and workerd's D1 and static assets are behind its `--experimental` flag. Versions
  are pinned.
- **Self-hosting is one machine.** The container keeps its data on a local volume; there is no failover.

## License

[MIT](LICENSE)
