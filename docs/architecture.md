# Architecture

This document follows a request from the browser to the model and back, then covers the agent's own work, the data
model, the WebSocket protocol, identity, and the decisions behind them.

## Packages

| Path                | Role                                                                                                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/protocol` | The contract, in Effect Schema: domain types, the HTTP API (`HttpApi`), WebSocket messages, errors                                                                     |
| `packages/coach`    | `Coach`: one user's agent, as Effect services. Knows nothing of its host: it takes any SQLite `SqlClient`, a `Model`, an `Alarm` and an `Events` sink                  |
| `apps/worker`       | The Worker (`src/index.ts`), `WorkspaceObject` (`src/workspace-object.ts`), the API over the coach (`src/api.ts`), accounts, and the infrastructure (`alchemy.run.ts`) |
| `apps/web`          | React SPA. Builds into `apps/worker/public/`, which the runtime serves as static assets                                                                                |
| `packages/evals`    | The eval harness; runs the same `Coach` on in-memory SQLite in Bun                                                                                                     |

## Request flow

1. The browser loads the SPA from static assets (single-page-application fallback). Only `/api/*`, `/mcp`,
   `/.well-known/*` and the files for agents run the Worker.
2. `GET /api/health` answers without auth. Every other `/api/*` request gets the per-isolate Better Auth instance and
   the checked settings (`openApp` in `src/index.ts`); a missing setting is answered with a 500 that names it.
3. `/api/auth/*` goes to Better Auth's handler (passkey registration and sign-in, session, sign-out, and the sign-in for
   agents), and so does `/.well-known/*`, where agents' apps look up how to sign in. `/mcp` and `/api/agents` are
   described under [The user's own agents](#the-users-own-agents).
4. For everything else, `handleApi`:
   - refuses a state-changing request or a WebSocket upgrade whose `Origin` is not the app's (`BETTER_AUTH_URL`), the
     request's own or listed in `ALLOWED_ORIGINS` (`originAllowed` in `src/http.ts`);
   - resolves the workspace (`resolveIdentity` in `src/identity.ts`): the signed-in account's `workspaceId`, else the
     anonymous workspace named by the signed `vitask_ws` cookie, else a newly minted one with a `Set-Cookie`.
     Only `GET /api/snapshot`, which the web app loads first, mints;
   - refuses a request meant for another workspace (`X-Vitask-Workspace`): the cookies can change under an open page. The
     page learns its workspace from the WebSocket's `hello`, and reloads when it is refused or greeted with another one;
   - forwards the request to the `WorkspaceObject` of that name. A WebSocket upgrade also says what let it in (`admit` in
     `src/sockets.ts`), and the object closes the connection when that ends: the session is signed out or expires, or an
     account takes over an anonymous workspace.
5. `WorkspaceObject.fetch` accepts the WebSocket, or serves the HTTP API: `WorkspaceApi` from the protocol package,
   with a handler per endpoint that calls the coach (`src/api.ts`). Requests are decoded with the contract's schemas,
   and every error has the contract's `ApiError` shape.
6. The coach asks a language model through TanStack AI (`packages/coach/src/model.ts`): Groq, or the providers listed in
   `AI_PROVIDERS`. Results reach the browser as WebSocket
   events.

Every response carries security headers: the asset server adds those in `apps/web/public/_headers` to the web app's files,
and `withSecurityHeaders` (`src/http.ts`) adds them to what the Worker answers. The page may only run scripts from its own
files, so nothing goes inline in `index.html`.

All user actions go over HTTP; those on tasks and timers are applied optimistically in the client, which sends the ones
on the same task or timer one after the other, in the order they were made. The WebSocket only
carries changes from the server.

The web app can be installed (`apps/web/public/app.webmanifest`). Its service worker, `public/sw.js`, is written by hand:

- It takes the page and its files from the network and keeps a copy for when there is no connection, so nobody gets an old
  version. What the API answers is never kept, so offline the app opens but shows no tasks.
- It shows system notifications for nudges, if the user turned them on in that browser (`src/lib/notifications.ts`) and is
  not looking at the app. The open page tells it to; there is no push service, so with the app closed nothing is shown.

## The agent's work: the database is the to-do list

A Durable Object can be evicted or crash at any moment, so the coach keeps nothing important in memory and has no job
queue either. What it still owes the user can be read from its tables:

| Row                                              | Means                     |
| ------------------------------------------------ | ------------------------- |
| a hype without a message                         | write the celebration     |
| a timer whose `nextFireAt` has passed            | write a nudge             |
| a size without minutes                           | guess the task's size     |
| a timing whose `checkAt` has passed              | guess when to do the task |
| a dump whose `added` is null                     | make tasks or steps of it |
| a `next` without a task                          | pick a task to start with |
| a change whose `risk` is `unchecked`             | look for a risk in it     |
| a session that is `wrapping_up`                  | write the debrief         |
| an `active` session whose `maxEndsAt` has passed | end it, then as above     |

`Coach.wake` (`packages/coach/src/coach.ts`) does everything that is due, then sets the object's one alarm to the next
moment something will be. Each job writes its result in the same transaction that makes it no longer due. So a crash at
any point only means that the next `wake` does the job again: the model may be asked twice, but the user never sees two
results, or none.

- **Starting.** Every change sets the alarm in its own transaction, so nothing is owed without something to wake the
  workspace for it. A change that makes work also starts the job at once (`kick`), and the alarm joins the running job:
  that keeps the object awake until it is done, or repeats it after a crash.
- **Failing.** If a job fails (a storage error), so does `alarm()`, and the platform retries it with backoff. A model
  that fails is not a failed job: every text has a canned fallback.
- **Timers.** After downtime longer than an interval, one nudge stands for all the missed ones and the interval starts
  over. A nudge waits for the user until they dismiss it (`dismissedAt`) or pause its timer; clients show the latest of
  each timer, and ring only for one that arrives while they are open. If the user turns a timer off or the session ends while its nudge is being written, the nudge is dropped.
- **Texts.** `Writer` asks the first model in the list, with a 20 s limit, and the next one if that gives nothing. Over the day's budget (its own, or the one all workspaces share), on a provider error or an empty
  answer it uses the fallback. Every attempt is logged in `turns`.
- **Suggestions.** With a decision model (`AI_DECIDER`, `src/decider.ts`), the coach guesses how long each new task without
  an estimate takes (`src/size.ts`). Such a model writes no text: it answers typed questions and says how sure it is. A guess
  that fails or is not sure enough is dropped, and never tried again.
  It also guesses when to do each new task (`src/timing.ts`), again when its text changes: now, soon or someday, and in a
  second question the day that the text names, if it seems to name one. The model picks that day from a calendar of two
  weeks. For a day further off it picks the month, and `checkAt` makes the coach look again when that is near; if that
  fails, it tries once a day. "Tomorrow" counts from the day the text was written, in the time zone the browser sent last.
  Clients work out the part of the list from this (`urgencyOf` in `packages/protocol/src/urgency.ts`), so a task moves to
  "now" the day before it is due without another request. What the user or an agent sets on the task itself wins.
- **Notes.** `POST /api/tasks/split` saves the user's notes, waits for the job that makes tasks of them (`src/split.ts`) and
  returns how many it added. The client picks the id, so sending it again adds nothing twice. Without a usable answer from a
  model every line becomes a task. The tasks are one entry in the change log, under the name "Coach", so one undo takes them back.
- **First steps.** The same request that sorts a task says whether it is too big or vague to start (`stuck`). For such a task
  the client offers `POST /api/tasks/:id/steps`: a dump with a `taskId`, for which a model writes up to four steps
  (`src/steps.ts`). They can be undone like the tasks from notes. Without a model there are none.
- **Free time.** "I have 15 minutes" asks no model: the client picks from the sizes and the parts of the list that are
  already there (`fittingTasks` in `apps/web/src/state/view.ts`).
- **Where to start.** When a session starts with two or more open tasks, it
  also picks the one to start with (`src/next.ts`), and says so only when that task clearly stands out, such as one that is due. `Meter` keeps both kinds of model within the budgets.

Tests run the coach on Effect's `TestClock`, so hours of timers pass in milliseconds. The integration test kills the
server while a text is being written, while a timer falls due and before one does, and checks that each result arrives
once, from the alarm alone.

## The user's own agents

Claude, ChatGPT, Cursor or any other MCP client can work in a user's workspace. The user gives it the address
`<BETTER_AUTH_URL>/mcp`; everything else happens in the browser.

**Signing in.** vitask is an OAuth 2.1 provider (Better Auth's `mcp` plugin, `src/auth.ts`) with one scope, `workspace`.

1. `/mcp` answers 401 and names the metadata under `/.well-known/`, which leads the app to the sign-in.
2. The app says who it is: with a document at an https address of its own (Client ID Metadata Documents; Claude,
   ChatGPT and VS Code do this), or by registering (Cursor). The document's address is a stranger's choice, so where it is
   fetched from matters: Cloudflare and workerd in the container refuse private addresses on the connection itself.
3. The browser opens `/connect/sign-in` (skipped with a session) and then `/connect`, where the user allows the agent.
   The name shown is the app's own claim, so the page also says where the access goes. Agents need an account: an
   anonymous visitor can make one on the way and keeps their workspace.
4. The app gets a token for an hour, meant for `/mcp` only, and one to renew it.

**Every request** to `/mcp` (`src/mcp.ts`) checks the token and then that the user's consent is still there
(`src/agents.ts`), so disconnecting an agent works at once although its token is still valid. The MCP protocol runs in
the Worker; a tool call goes on to the `WorkspaceObject` by RPC (`runTool`). Nothing is kept between requests.

**Files for agents** (`src/agent-files.ts`), written by the Worker because they name the deployment's own address:

| Path                                               | Tells                                                                    |
| -------------------------------------------------- | ------------------------------------------------------------------------ |
| `/auth.md`                                         | How an agent gets access                                                 |
| `/llms.txt`                                        | What the site is, and the tools                                          |
| `/mcp/server-card`, `/.well-known/ai-catalog.json` | The same for programs: an MCP server card, and the catalog that lists it |

`/auth.md` describes the sign-in above. It says plainly that vitask does not support the
[agentic registration](https://workos.com/auth-md) that the file name comes from, where an agent makes an account without
a browser: every agent here is let in by its user.

**Tools** (`src/tools.ts`): `get_workspace`, `add_tasks`, `update_task`, `delete_task`, `add_timer`, `update_timer`,
`delete_timer`, `start_session`, `end_session`. They call the same coach as the HTTP API, with the same limits.

**The change log.** Changes apply at once, without an approval step; instead, the user sees each one and can undo it. The
tools run with the coach's `Agent` reference set to the agent's name. Whenever it is set, the coach logs what a change
did to each row, before and after, in the transaction of the change (`note` in `coach.ts`, table `changes`, the last 200).

`undoChange` puts the rows back. It compares only the fields the agent changed: what the user did next to them stays, and
if any of them was changed again since, the undo is refused as a whole (`conflict`). Undoing a finished task also takes
back its hype. Starting or ending a session is logged but cannot be undone.

With a decision model (`AI_DECIDER`), the coach then looks at each change (`src/risk.ts`): is something that matters lost
or altered, and does the new text ask for money or a secret? If so, the user gets the change's toast again with a warning,
and the log keeps it. Changes that cannot do harm, such as an estimate or a finished task, are not checked, to spare the
day's tokens. No warning is no promise: the model can miss one, and without budget nothing is checked.

## WorkspaceObject

A thin shell around the coach (`apps/worker/src/workspace-object.ts`). The constructor builds one `ManagedRuntime` with
the coach on the object's own SQLite, its alarm, its sockets and the model, inside `ctx.blockConcurrencyWhile`, so no
request sees a half-open workspace. Opening runs the migrations and sets the alarm again; it never calls the model. The
HTTP API and `alarm()` share that runtime.

## Data model

One SQLite database per workspace. Columns are named like the contract's fields, and rows are decoded with the same
schemas. Migrations: `packages/coach/src/migrations.ts`.

| Table        | Holds                                                                                  |
| ------------ | -------------------------------------------------------------------------------------- |
| `tasks`      | Tasks and steps (`parentId`), status, estimate, chosen urgency, order, completion time |
| `timers`     | Care timers: label, purpose, instructions, interval, enabled, appearance, `nextFireAt` |
| `sessions`   | Focus sessions: status (`active`, `wrapping_up`, `ended`), max end, debrief            |
| `nudges`     | One row per timer fire, and when the user dismissed it                                 |
| `hypes`      | One celebration per completed task                                                     |
| `sizes`      | The coach's guess at how long a task without an estimate takes                         |
| `timings`    | The coach's guess at when to do a task, the day it names, and when to look again       |
| `dumps`      | Loose notes to make tasks of, or a task to find first steps for                        |
| `next`       | The task the coach suggests to start the latest session with                           |
| `turns`      | One row per model request: trigger, model, tokens, cost, latency, outcome              |
| `changes`    | What the user's own agents changed, with the rows before and after, for the undo       |
| `migrations` | Applied migrations                                                                     |

History does not grow forever (`store.ts`): a workspace keeps the last 200 changes, 100 sessions with their nudges and
1000 turns (more when that is what today's budget is counted from), and the hypes of its tasks and of the last ones deleted.

D1 (`apps/worker/migrations/`) holds the counters in `usage` and Better Auth's `user` (with `workspaceId`), `session`, `account`,
`verification`, `passkey` and `rateLimit` tables, and those of the sign-in for agents: `jwks`, `oauthClient`,
`oauthConsent`, the tokens and their companions. Alchemy applies its migrations, on Cloudflare and in development.
workerd alone has no way to, so in the self-hosting container the Worker does it before its first request or alarm
(`src/d1-migrations.ts`, `D1_MIGRATIONS=apply`).

## WebSocket protocol

Defined in `packages/protocol/src/ws.ts`. Path `/api/ws?protocol=3`; the server refuses other versions.
With `&timezone=` the client says where the user is, for the days that tasks name.

- On connect the server sends `hello` with a full `Snapshot`, in the transaction that read it, so every later change
  comes after it. It holds the server's clock, for countdowns on a computer whose own clock is off. Then, one event per change: `task.upserted`,
  `task.deleted`, `timer.upserted`, `timer.deleted`, `session.updated`, `nudge`, `nudge.dismissed`, `hype`, `task.sized`, `task.timed`, `task.suggested`, `turn.logged`,
  `budget.updated`, `agent.change` (also when one is undone).
- Client messages: `ping` (answered with `pong`, without waking a hibernating object) and `resync` (answered with a new
  `hello`). Anything else gets an `error`.
- No replay. A client that reconnects replaces its copy with the new `hello`; one that gets a message it cannot read asks
  for a `resync`. The client
  (`apps/web/src/state/socket.ts`) reconnects with jittered backoff, retries at once when the tab becomes visible or
  the browser comes online, and pings to detect dead connections.
- The sockets are hibernatable (`ctx.acceptWebSocket`); broadcasts go to `ctx.getWebSockets()`.

## Identity and accounts

- **Anonymous**: the `vitask_ws` cookie holds `workspaceId.HMAC(COOKIE_SECRET, "workspace:" + workspaceId)`. No
  server row. `HttpOnly`, `SameSite=Lax`, a year from the last visit, `Secure` when `BETTER_AUTH_URL` is https.
- **Expiry** (`src/expiry.ts`): only that cookie leads to an anonymous workspace, so one that nobody has used for 90 days
  (`ANONYMOUS_WORKSPACE_DAYS`) is deleted. The object keeps the time in its storage, moves it when it is used, and has its alarm
  set no later than that. When the time comes it asks D1 whether an account owns the workspace; if one does, or a
  browser has it open, the time starts over.
- **Account**: a Better Auth user (passkey only) with a unique `workspaceId`. The `user.create.before` hook
  (`src/auth.ts`) is the only place that picks it: the visitor's anonymous workspace if the cookie is valid and no
  account owns it, otherwise a new id. Signing up keeps your data.
- Once an account owns a workspace, the anonymous cookie naming it stops working (`anonymousWorkspace` checks D1).
  Signing out therefore gives a fresh, empty anonymous workspace without clearing cookies. Signing in from an
  anonymous browser opens the account's workspace and leaves the anonymous one alone (no merge).
- Passkeys: `rpID` is the hostname of `BETTER_AUTH_URL`. Sign-up is passkey-first: registration without a session
  creates the user (`requireSession: false`, `resolveUser`, `afterVerification`). The account gets a placeholder
  email under `.invalid` because Better Auth requires one.
- The session is read with `disableRefresh` on API requests (the auth handler owns the cookies) and cached in a
  signed cookie for 5 minutes, so most requests skip D1. A revoked session can keep working elsewhere for up to
  5 minutes. A WebSocket is the exception: it lasts as long as its session, so that is always read from D1.
- The Better Auth instance is cached per isolate only once it is ready: it initialises with D1 queries, and a request
  must not wait for I/O that belongs to another one. Concurrent cold requests each build their own.
- Rate limits count per client address, from `CF-Connecting-IP`. Cloudflare sets it; when self-hosting, Caddy does. Any
  other proxy in front has to replace the header too: a client that sets it itself has no limits, and without it Better
  Auth counts everyone as one client.
- New workspaces per address and the shared AI budget are counted in the D1 table `usage` (`src/usage.ts`), each in one
  statement, so requests that race cannot pass the limit together. Requests per workspace are counted in its object,
  the user's and their agents' apart.
- One address may use only part of the shared AI budget (`ADDRESS_DAILY_TOKEN_BUDGET`), however many workspaces it opens. The
  Worker tells the object who the visitor is, as an HMAC of the address (`countFor`); the object keeps that, because timers
  go on while nobody is there. Agents' calls count for the user's own address, if that is known. A bot with many
  addresses could still use up the shared budget, and then everyone gets the canned texts until midnight UTC. That is what
  the human check is for.
- **Human check** (`src/human.ts`): with `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`, a workspace gets AI only after
  Cloudflare Turnstile found its visitor human, once. The dashboard asks `GET /api/human`, loads Cloudflare's script only if
  the check is still due, and posts the token, which the object has Cloudflare confirm. Most people see nothing of it. Until
  then, or when a browser blocks it, everything works with the canned texts and without suggestions. This holds for
  accounts too, as a script can make those. A workspace that only an agent uses gets no AI until its user opens the app.
- Anyone may register an agent's app, as MCP asks. So bodies under `/api/auth` are limited to 16 KB, and apps that no user
  allows are deleted after a day (`deleteUnusedClients`).
- When an AI provider refuses, visitors see only the status. Its own words go to the server log, without the key.

## Configuration

Environment variables, read and checked in `apps/worker/src/env.ts`. An empty one counts as not set. `alchemy.run.ts`
(Cloudflare, development) and `deploy/wrangler.jsonc` (the container) pass them to the Worker.

| Variable                              | Default                 | Meaning                                                                                     |
| ------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------- |
| `GROQ_API_KEY`                        | empty                   | Groq key; needed unless `AI_PROVIDERS` is set                                               |
| `AI_PROVIDERS`                        | empty                   | Models at any provider, as JSON (see below). Replaces `GROQ_API_KEY` and `COACH_MODEL`      |
| `AI_DECIDER`                          | empty                   | A decision model for suggestions, as JSON (see below). Without it there are none            |
| `BETTER_AUTH_URL`                     | `http://localhost:5173` | The app's public origin; passkeys bind to its hostname. The default is for development only |
| `BETTER_AUTH_SECRET`, `COOKIE_SECRET` | generated by Alchemy    | Sign sessions and the anonymous cookie. The container needs them set                        |
| `COACH_MODEL`                         | `openai/gpt-oss-120b`   | A model at Groq                                                                             |
| `TURNSTILE_SITE_KEY`                  | empty                   | Public key of a Turnstile widget, for the human check. Without the two there is no check    |
| `TURNSTILE_SECRET_KEY`                | empty                   | Its secret key                                                                              |
| `DAILY_TOKEN_BUDGET`                  | 40000                   | AI tokens per workspace per UTC day                                                         |
| `SHARED_DAILY_TOKEN_BUDGET`           | 200000                  | AI tokens for all workspaces together per UTC day                                           |
| `ADDRESS_DAILY_TOKEN_BUDGET`          | 60000                   | How many of those one address may use                                                       |
| `MAX_SESSION_MINUTES`                 | 240                     | Sessions end by themselves after this                                                       |
| `MIN_TIMER_INTERVAL_SECONDS`          | 60                      | Shortest interval a care timer can be given; the built-in ones start at 20 and 60 minutes   |
| `ANONYMOUS_WORKSPACE_DAYS`            | 90                      | A workspace without an account is deleted after this long without use                       |
| `ALLOWED_ORIGINS`                     | empty                   | Extra origins allowed to call the API (not in the container)                                |
| `GROQ_BASE_URL`                       | empty                   | Another address for Groq's API; the tests' stand-in uses it                                 |

`AI_PROVIDERS` is a JSON list of models, asked in that order until one gives a text; after the last one comes the canned
text. Any provider with an OpenAI-compatible API works, on any host. Each entry has a `name` (for the activity log), a `url`
(up to and without `/chat/completions`), a `key` and a `model`, and may have `options` that go into every request (such as
`{"reasoning_effort": "low"}`: which ones a model takes differs) and a `price` (`{"input": 0.33, "output": 0.71}`, USD
per million tokens; without it the log shows no cost). All of them share the token budgets.

`AI_DECIDER` is one decision model behind the API that TypeSafe made for Jev, which Cloudflare's Clef speaks too:
`{"name", "url", "key", "model", "price"?}`, with the full address in `url` and the price in USD per million input tokens.

## Decisions and trade-offs

- **Cloudflare, with a way out.** Durable Objects fit one agent per user exactly: an address, a database and a clock
  each. Alchemy deploys and runs it locally, but only `alchemy.run.ts` knows about it: `src/` is a plain Worker, so
  the same bundle runs in Cloudflare's open-source `workerd` on any machine. This replaced celld, a third-party runtime
  that needed several workarounds.
- **Bun for the tooling, no Node.** It installs the packages, runs Alchemy (which starts about a third faster than on
  Node) and the scripts, formats, lints, type checks and tests the code, and bundles the Worker for the container. The web
  app is built by Vite, on Bun. The app itself runs on workerd, which takes JavaScript, so Bun's native compiler
  (`bun compile`) and bytecode do not apply to it.
- **One alarm instead of a job library.** pi-durable was chosen for the coach chat, whose long tool-using turns needed
  checkpoints. What is left is three kinds of one-step jobs, and those are simpler as rows and an alarm.
- **Not Effect Cluster.** It solves the same problem (one addressable entity per user) but needs its own servers and a
  shared database, and does not run on Cloudflare.
- **Effect.** The contract, the HTTP API, SQL, settings and tests come from one library, and the coach's needs are in
  its types, so tests and evals swap the host instead of mocking it. Better Auth and the identity rules stay ordinary
  promise code. The cost is a larger web bundle than with zod (about 20 kB gzipped).
- **The official MCP SDK, not Effect's `McpServer`.** There are two generations of the protocol in use, with sessions
  (2025) and without (2026-07-28). Effect's server keeps the sessions of older clients in memory, which a Durable Object
  loses whenever it sleeps, and its stateless mode serves only the new clients. The SDK serves both without keeping
  anything.
- **Undo instead of approval.** An agent's app usually asks its user before it uses a tool, so a second question here
  would mostly be clicked away. An undo costs nothing until it is needed.
- **No chat.** v2 had a coach chat with tools, approval cards, memory and focus plans. It was removed because it had
  grown bigger than the app around it.
- **WebSockets instead of Durable Streams.** v1 used Durable Streams for session events. In v2 the state already
  lives in the object that holds the sockets, so a hibernatable WebSocket with a snapshot on connect and one event
  per change is simpler: no second store, no offsets, and a reconnect just resyncs. Lost events cannot leave the
  client wrong because every reconnect replaces its copy.
- **No SSR.** The app is behind a per-user workspace and is useless without JavaScript and a socket, so server
  rendering would add a rendering runtime to the Worker for no SEO or first-paint gain worth having.
- **One reducer store, no data library.** The server pushes every change, so the client is a pure reducer over the
  snapshot plus optimistic operations. TanStack Query's cache would duplicate that.
- **Passkeys only.** No passwords to store or reset, no email to verify. GitHub sign-in was built and then removed to
  keep one path well tested.
