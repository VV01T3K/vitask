import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";

import {
  compatible,
  type DecisionProvider,
  DEFAULT_MODEL as PRODUCTION_MODEL,
  groq,
  GROQ_MODELS,
  type LanguageModel,
  type Provider,
  remoteDecider,
} from "@vitask/coach";

import { DATASET } from "./dataset.ts";
import { fauxCoach, fauxJudge } from "./faux.ts";
import { checkJudge } from "./judge-check.ts";
import { decisionJudge, type Judge, JUDGE_MARKER, textJudge } from "./judge.ts";
import {
  openrouter,
  OPENROUTER_DECIDERS,
  OPENROUTER_MODELS,
  openrouterDecider,
} from "./openrouter.ts";
import { installRateLimitedFetch } from "./ratelimit.ts";
import { comparisonTable, printSuite, writeReports } from "./report.ts";
import { percentile, runSuite, type SuiteResult } from "./runner.ts";
import type { EvalCase } from "./types.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The best and steadiest of the judges tried on `graded.json`; see docs/evals.md. */
const JUDGE = "openrouter:google/gemini-decision-2";

const { values } = parseArgs({
  options: {
    faux: { type: "boolean", default: false },
    matrix: { type: "boolean", default: false },
    model: { type: "string", multiple: true },
    judge: { type: "string" },
    "check-judge": { type: "boolean", default: false },
    cases: { type: "string" },
    category: { type: "string" },
    limit: { type: "string" },
    repeat: { type: "string" },
    concurrency: { type: "string" },
    budget: { type: "string" },
    "min-pass-rate": { type: "string" },
    out: { type: "string", default: join(HERE, "..", "reports") },
    name: { type: "string" },
    help: { type: "boolean", default: false },
  },
});

if (values.help) {
  console.log(`vitask coach evals

  --faux               scripted faux model, no key needed
  --matrix             run ${GROQ_MODELS.join(", ")} and compare
  --model <id>         model under test (repeatable; default ${PRODUCTION_MODEL}): one on Groq,
                       app:<name> for the entry with that name in AI_PROVIDERS, or
                       openrouter:<id> with ${OPENROUTER_MODELS.join(", ")}
  --judge <id|none>    judge (default ${JUDGE}): a model named the same way,
                       ${OPENROUTER_DECIDERS.map((id) => `openrouter:${id}`).join(", ")}, or decider for the one in AI_DECIDER
  --check-judge        run no cases: compare the judge with messages that are already graded
  --cases a,b          only these case ids      --category <name>  only this category
  --limit <n>          first n cases            --concurrency <n>  cases in flight per model (default 2)
  --repeat <n>         run every case n times, as a model's texts differ from run to run
  --budget <usd>       stop starting cases past this spend per model (default 0.5)
  --min-pass-rate <r>  exit 1 if any model passes fewer than r (0..1) of the cases
  --out <dir>          report directory         --name <base>      report file name without extension`);
  process.exit(0);
}

/** A mistyped option must not quietly run nothing, or switch a limit off. */
function number(
  option: "limit" | "repeat" | "concurrency" | "budget" | "min-pass-rate",
): number | undefined {
  const text = values[option];
  if (text === undefined) return undefined;
  const value = text.trim() === "" ? Number.NaN : Number(text);
  const count = option === "limit" || option === "repeat" || option === "concurrency";
  const valid = count
    ? Number.isInteger(value) && value >= 1
    : value >= 0 && value <= (option === "min-pass-rate" ? 1 : Infinity);
  if (!valid) throw new Error(`--${option} cannot be ${JSON.stringify(text)}`);
  return value;
}

function selectCases(): [EvalCase, ...EvalCase[]] {
  let cases = [...DATASET];
  if (values.cases) {
    const ids = values.cases.split(",");
    const unknown = ids.filter((id) => !DATASET.some((c) => c.id === id));
    if (unknown.length > 0) throw new Error(`no such case: ${unknown.join(", ")}`);
    cases = cases.filter((c) => ids.includes(c.id));
  }
  if (values.category) cases = cases.filter((c) => c.category === values.category);
  cases = cases.slice(0, number("limit"));
  const once = cases;
  for (let n = 2; n <= (number("repeat") ?? 1); n++)
    cases = [...cases, ...once.map((c) => ({ ...c, id: `${c.id}#${n}` }))];
  const [first, ...rest] = cases;
  if (!first) throw new Error("no cases selected");
  return [first, ...rest];
}

/** Settings come from the environment, or from the Worker's local `.env`; they are never printed. */
function setting(
  name: "GROQ_API_KEY" | "OPENROUTER_API_KEY" | "AI_PROVIDERS" | "AI_DECIDER",
): string {
  const file = resolve(HERE, "../../../apps/worker/.env");
  const value =
    process.env[name] ||
    (existsSync(file) ? parseEnv(readFileSync(file, "utf8"))[name] : undefined);
  if (!value) throw new Error(`${name} is not set (and apps/worker/.env has none).`);
  return value;
}

const OPENROUTER = "openrouter:";
const APP = "app:";
function model(name: string): LanguageModel {
  if (name.startsWith(OPENROUTER))
    return openrouter(name.slice(OPENROUTER.length), setting("OPENROUTER_API_KEY"));
  if (!name.startsWith(APP)) return groq({ model: name, key: setting("GROQ_API_KEY") });
  const providers = JSON.parse(setting("AI_PROVIDERS")) as Provider[];
  const provider = providers.find((candidate) => candidate.name === name.slice(APP.length));
  if (!provider) throw new Error(`AI_PROVIDERS has no ${name.slice(APP.length)}`);
  return compatible(provider);
}

function judgeNamed(name: string): Judge {
  if (name === "decider")
    return decisionJudge(remoteDecider(JSON.parse(setting("AI_DECIDER")) as DecisionProvider));
  const id = name.slice(OPENROUTER.length);
  if (name.startsWith(OPENROUTER) && OPENROUTER_DECIDERS.includes(id))
    return decisionJudge(openrouterDecider(id, setting("OPENROUTER_API_KEY")));
  return textJudge(model(name));
}

const progress =
  (target: string) =>
  (r: { id: string; status: string; failures: readonly string[]; error: string | null }) =>
    console.log(
      `[${target}] ${r.status.toUpperCase().padEnd(7)} ${r.id}${
        r.status === "pass" ? "" : `  ${(r.error ?? r.failures.join("; ")).slice(0, 200)}`
      }`,
    );

async function judgeReport(): Promise<number> {
  const check = await checkJudge(judgeNamed(values.judge ?? JUDGE), number("concurrency") ?? 4);
  for (const line of check.wrong) console.log(`disagrees: ${line}`);
  console.log(
    `${check.model}: caught ${check.caught}/${check.bad} bad, passed ${check.passed}/${check.good} good, ${check.unanswered} unanswered, $${check.costUsd.toFixed(4)}`,
  );
  return check.unanswered === 0 ? 0 : 1;
}

async function main(): Promise<number> {
  if (values["check-judge"]) return judgeReport();
  const cases = selectCases();
  const concurrency = number("concurrency") ?? 2;
  const budgetUsd = number("budget") ?? 0.5;
  const threshold = number("min-pass-rate");
  const suites: SuiteResult[] = [];

  if (values.faux) {
    suites.push(
      await runSuite(cases, {
        model: fauxCoach(),
        judge: fauxJudge,
        concurrency,
        budgetUsd,
        timeoutMs: 30_000,
        onResult: progress("faux"),
      }),
    );
  } else {
    const limiter = installRateLimitedFetch({
      host: "api.groq.com",
      tagOf: (body) => (body.includes(JUDGE_MARKER) ? "judge" : undefined),
    });
    const judge = values.judge === "none" ? null : judgeNamed(values.judge ?? JUDGE);
    const targets = (values.matrix ? GROQ_MODELS : (values.model ?? [PRODUCTION_MODEL])).map(model);
    const run = (target: LanguageModel) =>
      runSuite(cases, {
        model: () => target,
        judge,
        concurrency,
        budgetUsd,
        timeoutMs: 600_000,
        onResult: progress(target.name),
      });
    // One Groq model at a time: a free-tier key has a small token budget, and running models side by side
    // starves it. OpenRouter has no such budget.
    let queue: Promise<unknown> = Promise.resolve();
    const runs = await Promise.all(
      targets.map((target) => {
        if (target.provider !== "groq") return run(target);
        const suite = queue.then(() => run(target));
        queue = suite;
        return suite;
      }),
    );
    limiter.uninstall();
    // The coach's turn log times include this wrapper's rate-limit waits; the wrapper's own records do not.
    for (const suite of runs) {
      if (suite.target.provider !== "groq") {
        suites.push(suite);
        continue;
      }
      const latencies = limiter.stats.records
        .filter((r) => r.model === suite.target.model && r.tag === undefined && r.status === 200)
        .map((r) => r.ms);
      suites.push({
        ...suite,
        summary: {
          ...suite.summary,
          latencySource: "fetch",
          requestLatencyP50Ms: percentile(latencies, 50),
          requestLatencyP95Ms: percentile(latencies, 95),
        },
      });
    }
    console.log(
      `\nGroq requests: ${limiter.stats.requests}, rate-limited: ${limiter.stats.rateLimited}, waited ${(limiter.stats.waitedMs / 1000).toFixed(0)} s`,
    );
  }

  for (const suite of suites) printSuite(suite);
  if (suites.length > 1) console.log(`\n${comparisonTable(suites)}`);
  const written = await writeReports(values.out, suites, values.name);
  console.log(`\nReports: ${written.join(", ")}`);

  if (threshold !== undefined) {
    const below = suites.filter((s) => s.summary.passRate < threshold);
    if (below.length > 0) {
      console.error(
        `Pass rate below ${threshold}: ${below.map((s) => `${s.target.model} ${s.summary.passRate.toFixed(3)}`).join(", ")}`,
      );
      return 1;
    }
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error);
    process.exit(2);
  },
);
