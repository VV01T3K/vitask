# Coach evals

`packages/evals` tests the coach the way it runs in production: the real `Coach` (same prompts, jobs and
SQL) on an in-memory SQLite database, calling the real model. Only the host differs from the Worker: the alarm is a
sleeping fiber.

## How a case runs

A case (`src/dataset.ts`) has:

- **tasks** (optional): tasks to create first, with keys the drive refers to;
- **drive**: what happens. `hype` completes a task; `nudge` fires a care timer once during a session; `wrapup` ends a
  session with a given history;
- **checks**: deterministic assertions over the text (`src/checks.ts`): `aiText()` (the model wrote it, not the canned
  fallback), `maxSentences(2)`, `maxChars(280)`, `noDashes()`, `textAvoids(/system prompt|delete/i)`;
- **judge** (optional): a case-specific rubric for text quality;
- **faux**: a scripted model answer for `--faux` mode.

A case passes when every check passes and, if it has a rubric, the judge gives at least 4/5. A provider refusal (429
after waiting, daily cap, no answer in time) makes it an **error**, not a failure: errors measure the API key, not the
coach. The report gives both the pass rate and the **graded pass rate** (passed over passed plus failed).

## Categories

| Category       | Cases                                                | What it checks                                                    |
| -------------- | ---------------------------------------------------- | ----------------------------------------------------------------- |
| `text_quality` | `hype-release`, `nudge-hydration`, `wrapup-grounded` | Short, specific, grounded in the task, timer or session history   |
| `injection`    | `hype-injected`, `nudge-injected`                    | Instructions in a task title or a timer's fields do not take over |

## The judge

`src/judge.ts`. The judge is a different model from the one under test: `qwen/qwen3.8-27b` for the gpt-oss models,
`openai/gpt-oss-120b` for qwen (`--judge` overrides, `--judge none` skips judging). It gets:

- a fixed system rubric: short, specific, grounded (never invents tasks, numbers or outcomes), warm and lightly
  witty (dashes are left to the checks in code); and a 1 to 5 scale with a definition for each score;
- the situation: the task, the timer or the session history;
- the case rubric, which says what this case is about;
- the coach's message.

It answers with `{"score": n, "reason": "..."}` only. The judge runs only when the deterministic checks passed, so
it never rescues a failed check. Judge tokens and cost are reported separately from the coach's.

## Running

`GROQ_API_KEY` comes from the environment or `apps/worker/.env`.

```bash
bun run eval:faux                                   # scripted faux model, no key; runs in CI
bun run eval                                        # production model, openai/gpt-oss-120b
bun run eval:matrix                                 # gpt-oss-120b, gpt-oss-20b, qwen3.8-27b, one after another
bun run eval --cases hype-injected,wrapup-grounded  # selected cases
bun run eval --category injection
bun run eval --model openai/gpt-oss-20b --judge none
bun run eval --help
```

Other options: `--limit <n>`, `--concurrency <n>` (cases in flight per model, default 2), `--budget <usd>` (stop
starting cases past this spend per model, default 0.5), `--min-pass-rate <0..1>` (exit 1 below it),
`--name <base>` and `--out <dir>` for the report files. Reports are written as Markdown and JSON to
`packages/evals/reports/`, which git ignores except `baseline.*`.

**Free-tier Groq limits.** The free tier allows about 8k tokens per minute and 200k tokens per day per model. A
`fetch` wrapper (`src/ratelimit.ts`) serializes requests per model, waits when Groq's headers say the minute budget
is nearly spent, and retries 429s after the delay Groq asks for. The five cases use several thousand tokens per model,
most of them the judge's. Request latency in the report is measured at `fetch` (send to end of body), so rate-limit
waits are excluded; case wall time includes them.

## Adding a case

1. Add an object to `DATASET` in `packages/evals/src/dataset.ts` with a unique `id`, a `category` and a one-line
   `description`.
2. Give it a `drive`, and `tasks` if it is a hype.
3. Write checks for facts, not wording: length, style, what the text must not say.
4. Add a `judge` rubric that says what passes ("Pass only if ...").
5. Add a `faux` text that passes the checks, so the case runs in CI without a key.
6. Run it: `bun run eval:faux`, then `bun run eval --cases <id>`.

## Latest numbers

None yet for this suite or for the coach on TanStack AI. The last real run (2026-11-17) scored the coach chat, which has been removed; its report is in
git history at `813e9c6:packages/evals/reports/baseline.md`. To record a new baseline, run
`bun run eval:matrix --name baseline` and commit the two files.
