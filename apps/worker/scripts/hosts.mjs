// Runs the app for the integration and browser tests: `alchemy dev`, or the self-hosting container, each with its own
// port and throwaway data; and a stand-in for Groq, so the tests need no key.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const workerDir = resolve(import.meta.dirname, "..");
const repo = resolve(workerDir, "../..");
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

/** Answers every decision with the middle of its choices, and every chat completion with `answer(prompt)`, after `delayMs`. */
export async function standInForGroq({ answer, delayMs = 0 }) {
  const server = createHttpServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { model, messages, questions, state } = JSON.parse(body);
    if (questions) {
      const answers = Object.entries(questions).map(([id, { type, criteria }]) => {
        if (type === "noul") {
          const word = id === "stuck" ? "Thesis" : "password";
          return [id, { type, noul: JSON.stringify(state).includes(word) ? 0.95 : 0.05 }];
        }
        if (type === "choice") {
          // The last option, so that a test can tell it was chosen.
          const choice = Object.keys(criteria).at(-1);
          return [id, { type, choice, probabilities: { [choice]: 0.95 }, confidence: 0.95 }];
        }
        if (type !== "score") throw new Error(`The stand-in cannot answer a ${type} question`);
        const score = Math.floor(criteria.length / 2);
        return [id, { type, score, legend: {}, probabilities: { [score]: 0.9 }, confidence: 0.9 }];
      });
      const usage = { input_tokens: 50, output_tokens: 0 };
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({ success: true, result: { answers: Object.fromEntries(answers), usage } }),
      );
      return;
    }
    const last = messages.at(-1).content;
    const prompt = typeof last === "string" ? last : last.map((part) => part.text ?? "").join("");
    await sleep(delayMs);
    const chunk = (choice, extra) =>
      `data: ${JSON.stringify({
        id: "stand-in",
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: null, ...choice }],
        ...extra,
      })}\n\n`;
    const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
    response.setHeader("content-type", "text/event-stream");
    response.end(
      chunk({ delta: { role: "assistant", content: answer(prompt) } }) +
        chunk({ finish_reason: "stop" }) +
        `data: ${JSON.stringify({ id: "stand-in", object: "chat.completion.chunk", created: 1, model, choices: [], usage })}\n\n` +
        "data: [DONE]\n\n",
    );
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}/openai/v1`,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** `child` and everything it started, also what left its process group. */
function killTree(child) {
  const all = execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const tree = new Set([child.pid]);
  for (let size = 0; size !== tree.size;) {
    size = tree.size;
    for (const [pid, parent] of all) if (tree.has(parent)) tree.add(pid);
  }
  for (const pid of tree) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

/** `alchemy dev`: Cloudflare's runtime with local storage. */
async function alchemy(env) {
  const port = await freePort();
  const data = mkdtempSync(join(tmpdir(), "vitask-"));
  const base = `http://localhost:${port}`;
  let child;
  let log = "";
  return {
    base,
    log: () => log,
    launch() {
      child = spawn("bun", ["run", "alchemy", "dev", "--stage", "test", "--no-input"], {
        cwd: workerDir,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          PORT: String(port),
          ALCHEMY_DIR: data,
          BETTER_AUTH_URL: base,
          DO_NOT_TRACK: "1",
          NO_COLOR: "1",
          ...env,
        },
      });
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk) => (log += chunk));
    },
    kill: () => killTree(child),
    remove() {
      if (child) killTree(child);
      rmSync(data, { recursive: true, force: true });
    },
  };
}

/** The container that deploy/Dockerfile builds, with its data on a volume. */
async function container(env) {
  const port = await freePort();
  const name = `vitask-test-${process.pid}`;
  const base = `http://localhost:${port}`;
  const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" });
  execFileSync("docker", ["build", "-q", "-t", name, "-f", "deploy/Dockerfile", "."], {
    cwd: repo,
    stdio: ["ignore", "ignore", "inherit"],
  });
  const settings = {
    ...env,
    BETTER_AUTH_URL: base,
    BETTER_AUTH_SECRET: "test-auth-secret-0123456789abcdef0123",
    COOKIE_SECRET: "test-cookie-secret-0123456789abcdef01",
  };
  docker(
    "create",
    "--name",
    name,
    "-p",
    `127.0.0.1:${port}:8787`,
    "-v",
    `${name}:/data`,
    ...Object.entries(settings).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
    name,
  );
  return {
    base,
    log: () => execFileSync("sh", ["-c", `docker logs ${name} 2>&1`], { encoding: "utf8" }),
    launch: () => docker("start", name),
    kill: () => docker("kill", name),
    remove() {
      docker("rm", "-f", name);
      docker("volume", "rm", name);
      docker("rmi", name);
    },
  };
}

const HOSTS = { alchemy, container };

/** Prepares a host by name; `start` launches it and waits until it answers. */
export async function createHost(name, env) {
  if (!Object.hasOwn(HOSTS, name))
    throw new Error(`Unknown host ${name}: use alchemy or container`);
  const host = await HOSTS[name](env);
  return {
    ...host,
    async start() {
      host.launch();
      for (let i = 0; i < 240; i++) {
        try {
          if ((await fetch(`${host.base}/api/health`)).ok) return;
        } catch {
          // not listening yet
        }
        await sleep(250);
      }
      throw new Error("The server did not start");
    },
  };
}
