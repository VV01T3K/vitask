#!/usr/bin/env bun
// End-to-end check of the Worker over real HTTP and WebSockets, on `alchemy dev` or in the self-hosting container:
//   bun run test:integration            (after `bun run build`; needs no key)
//   bun run test:integration:container  (needs Docker)
// The server is killed in the middle, and the coach has to finish its work after the restart from its alarms alone.
import { createHost, sleep, standInForGroq } from "./hosts.mjs";

const hostName = process.argv[2] ?? "alchemy";
const MODEL_DELAY_MS = 3_000;
/** Longer than the others are left alone for. */
const LIFETIME_MS = 45_000;
const groq = await standInForGroq({
  answer: () => "Written by the model.",
  delayMs: MODEL_DELAY_MS,
});
// The container reaches only public addresses, so there the real Groq refuses this key and the coach's own texts are
// used instead.
const host = await createHost(hostName, {
  MIN_TIMER_INTERVAL_SECONDS: "2",
  // On alchemy all others here share an address, 127.0.0.1. In the container they have none, and a refused request, as all
  // are there, gives everything back; so there it is too little for a single one.
  ADDRESS_DAILY_TOKEN_BUDGET: hostName === "alchemy" ? "20000" : "100",
  ANONYMOUS_WORKSPACE_DAYS: String(LIFETIME_MS / (24 * 60 * 60_000)),
  ...(hostName === "alchemy"
    ? {
        AI_PROVIDERS: JSON.stringify([
          { name: "stand-in", url: groq.url, key: "not-a-key", model: "any" },
        ]),
      }
    : { GROQ_API_KEY: "not-a-key" }),
});
const source = hostName === "alchemy" ? "ai" : "fallback";
const { base } = host;
const results = [];

class Client {
  jar = new Map();
  get cookie() {
    return [...this.jar].map(([name, value]) => `${name}=${value}`).join("; ");
  }
  async request(method, path, body, headers = {}) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        Origin: base,
        ...(this.cookie ? { Cookie: this.cookie } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    for (const set of response.headers.getSetCookie()) {
      const [pair] = set.split(";");
      const at = pair.indexOf("=");
      this.jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  async ok(method, path, body) {
    const answer = await this.request(method, path, body);
    assert(answer.status < 300, `${method} ${path}: ${JSON.stringify(answer)}`);
    return answer.body;
  }
  snapshot() {
    return this.ok("GET", "/api/snapshot");
  }
  /** Leaves one timer on, so that the nudges are easy to count. */
  async onlyTimer(intervalSeconds) {
    for (const timer of (await this.snapshot()).timers)
      await this.ok("PATCH", `/api/timers/${timer.id}`, { enabled: false });
    const { id } = await this.ok("POST", "/api/timers", { label: "Stretch", intervalSeconds });
    await this.ok("POST", "/api/session/start");
    return (await this.snapshot()).timers.find((timer) => timer.id === id);
  }
  socket() {
    const ws = new WebSocket(`${base.replace("http", "ws")}/api/ws?protocol=3`, {
      headers: { Cookie: this.cookie, Origin: base },
    });
    const messages = [];
    ws.onmessage = (event) => messages.push(JSON.parse(event.data));
    return {
      close: () => ws.close(),
      async next(what, match) {
        for (let waited = 0; waited < 15_000; waited += 50) {
          const found = messages.find(match);
          if (found) return found;
          await sleep(50);
        }
        throw new Error(`No ${what} on the WebSocket: ${JSON.stringify(messages)}`);
      },
    };
  }
}

async function check(name, run) {
  const started = Date.now();
  try {
    const detail = await run();
    results.push(true);
    console.log(`PASS ${name} (${Date.now() - started} ms)${detail ? ` - ${detail}` : ""}`);
  } catch (error) {
    results.push(false);
    console.log(`FAIL ${name}: ${error?.stack ?? error}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  const launched = Date.now();
  await host.start();
  console.log(`${hostName} up in ${Date.now() - launched} ms`);
  const alice = new Client();
  const bob = new Client();
  const carol = new Client();
  const dave = new Client();
  await dave.snapshot();
  await dave.ok("POST", "/api/tasks", { title: "Never came back" });
  const daveLeft = Date.now();

  await check("the web app is served, also at its own routes", async () => {
    for (const path of ["/", "/dashboard", "/connect", "/connect/sign-in"]) {
      const response = await fetch(base + path, { headers: { "Sec-Fetch-Mode": "navigate" } });
      const html = await response.text();
      assert(
        response.status === 200 && html.includes('id="root"'),
        `${path}: ${response.status} ${html.slice(0, 200)} (run \`bun run build\` first)`,
      );
      const script = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
      const asset = await fetch(base + script);
      assert(asset.ok && /javascript/.test(asset.headers.get("content-type")), `asset ${script}`);
    }
  });

  await check("no answer can be framed, and personal ones are not cached", async () => {
    for (const path of ["/", "/connect", "/theme.js", "/api/snapshot", "/api/auth/get-session"]) {
      const { headers } = await fetch(base + path);
      const policy = headers.get("Content-Security-Policy") ?? "";
      assert(policy.includes("frame-ancestors 'none'"), `${path} may be framed: ${policy}`);
      assert(headers.get("X-Content-Type-Options") === "nosniff", `${path} may be sniffed`);
      if (path.startsWith("/api/"))
        assert(/no-store/.test(headers.get("Cache-Control")), `${path} may be cached`);
      else
        assert(
          /script-src 'self' https:\/\/challenges\.cloudflare\.com;/.test(policy),
          `${path} may run any script: ${policy}`,
        );
    }
  });

  await check("two cookies get isolated workspaces", async () => {
    await Promise.all([alice.snapshot(), bob.snapshot(), carol.snapshot()]);
    assert(alice.cookie && alice.cookie !== bob.cookie, "expected two different cookies");
    await alice.ok("POST", "/api/tasks", { title: "Alice only" });
    const has = async (client) =>
      (await client.snapshot()).tasks.some((task) => task.title === "Alice only");
    assert(await has(alice), "alice should see her task");
    assert(!(await has(bob)), "bob must not see alice's task");
  });

  await check("one address cannot open workspaces without end", async () => {
    const visit = () =>
      fetch(`${base}/api/snapshot`, { headers: { "CF-Connecting-IP": "203.0.113.7" } });
    const visits = await Promise.all(Array.from({ length: 21 }, visit));
    const refused = visits.filter(({ status }) => status === 429);
    assert(refused.length === 1, `${refused.length} of 21 refused`);
    assert(!refused[0].headers.has("Set-Cookie"), "a refused visitor must not get a workspace");
  });

  await check("one address gets only its share of the AI budget, whatever it says", async () => {
    const from = { "CF-Connecting-IP": "203.0.113.9", "X-Vitask-Visitor": "someone else" };
    const bots = [new Client(), new Client()];
    // Together they ask for more than the address may use, and each for less than a workspace may.
    await Promise.all(
      bots.map(async (bot) => {
        await bot.request("GET", "/api/snapshot", undefined, from);
        for (let n = 0; n < 8; n++) {
          const { body: task } = await bot.request("POST", "/api/tasks", { title: "Spend" }, from);
          await bot.request("PATCH", `/api/tasks/${task.id}`, { status: "done" }, from);
        }
      }),
    );
    const refused = async () => {
      const logs = bots.map((bot) => bot.request("GET", "/api/turns", undefined, from));
      return (await Promise.all(logs))
        .flatMap(({ body }) => body.turns)
        .find(({ outcome }) => outcome === "budget_exhausted");
    };
    let turn;
    for (let waited = 0; !turn && waited < 5_000; waited += 100) {
      await sleep(100);
      turn = await refused();
    }
    assert(/network/.test(turn?.error), `not refused: ${JSON.stringify(turn)}`);
  });

  await check("a workspace takes only so many requests a minute", async () => {
    const flood = new Client();
    await flood.snapshot();
    // More than two minutes' worth, in case the minute changes on the way.
    const answers = await Promise.all(
      Array.from({ length: 650 }, () => flood.request("GET", "/api/turns")),
    );
    const refused = answers.filter(({ status }) => status === 429);
    assert(refused.length > 0 && refused[0].body.error.code === "rate_limited", "never refused");
    await alice.snapshot();
  });

  await check("auth endpoints answer and refuse foreign origins", async () => {
    assert((await alice.ok("GET", "/api/auth/get-session")) === null, "nobody is signed in");
    const options = await alice.ok("GET", "/api/auth/passkey/generate-authenticate-options");
    assert(options.challenge && options.rpId === "localhost", JSON.stringify(options));
    const foreign = await alice.request(
      "POST",
      "/api/auth/sign-out",
      {},
      { Origin: "https://evil.example" },
    );
    assert(foreign.status === 403, `foreign origin: ${JSON.stringify(foreign)}`);
  });

  await check("an agent's app finds its way to the sign-in page", async () => {
    const refused = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
    const metadata = /resource_metadata="([^"]+)"/.exec(refused.headers.get("WWW-Authenticate"));
    assert(refused.status === 401 && metadata, `${refused.status} ${await refused.text()}`);
    const resource = await (await fetch(metadata[1])).json();
    assert(resource.resource === `${base}/mcp`, JSON.stringify(resource));
    const discovery = `${base}/.well-known/oauth-authorization-server${new URL(resource.authorization_servers[0]).pathname.replace(/\/$/, "")}`;
    const server = await (await fetch(discovery)).json();
    const redirect = "http://127.0.0.1:4111/callback";
    const registered = await fetch(server.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "An agent",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
      }),
    });
    const { client_id } = await registered.json();
    const authorize = new URL(server.authorization_endpoint);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: redirect,
      scope: "workspace",
      state: "state",
      resource: resource.resource,
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
    }).toString();
    // As a browser opens it.
    const opened = await fetch(authorize, {
      headers: { "Sec-Fetch-Mode": "navigate" },
      redirect: "manual",
    });
    const page = opened.headers.get("Location");
    assert(new URL(page, base).pathname === "/connect/sign-in", `sent to ${page}`);
  });

  await check("the files for agents name this server", async () => {
    for (const path of [
      "/auth.md",
      "/llms.txt",
      "/mcp/server-card",
      "/.well-known/ai-catalog.json",
    ]) {
      const text = await (await fetch(base + path)).text();
      assert(text.includes(`${base}/mcp`), `${path}: ${text.slice(0, 200)}`);
    }
  });

  await check("foreign origins, bad input and unknown endpoints are refused", async () => {
    const refused = async (status, code, ...request) => {
      const answer = await alice.request(...request);
      assert(answer.status === status && answer.body.error.code === code, JSON.stringify(answer));
    };
    const foreign = { Origin: "https://evil.example" };
    await refused(403, "forbidden_origin", "POST", "/api/tasks", { title: "x" }, foreign);
    await refused(400, "bad_request", "POST", "/api/tasks", { title: "", hack: true });
    await refused(400, "bad_request", "GET", "/api/ws");
    const elsewhere = { "X-Vitask-Workspace": "another" };
    await refused(401, "unauthorized", "POST", "/api/tasks", { title: "x" }, elsewhere);
    const stranger = await fetch(`${base}/api/tasks`, { method: "POST", body: "{}" });
    assert(stranger.status === 401, `a write made a new workspace: ${stranger.status}`);
    await refused(404, "not_found", "GET", "/api/nope");
    const huge = { client_name: "x".repeat(20_000), redirect_uris: ["http://127.0.0.1/"] };
    await refused(400, "bad_request", "POST", "/api/auth/oauth2/register", huge);
  });

  await check("live connections open on their own path only", async () => {
    const opened = await new Promise((done) => {
      const ws = new WebSocket(`${base.replace("http", "ws")}/api/snapshot?protocol=3`, {
        headers: { Cookie: alice.cookie, Origin: base, "X-Vitask-Session": "made-up" },
      });
      ws.onopen = () => done(true);
      ws.onerror = ws.onclose = () => done(false);
    });
    assert(!opened, "a connection opened where nothing checks what lets it in");
  });

  const socket = alice.socket();
  await check("changes and the coach's texts arrive on the WebSocket", async () => {
    const { snapshot } = await socket.next("hello", (m) => m.type === "hello");
    assert(
      snapshot.tasks.some((task) => task.title === "Alice only"),
      "hello carries the snapshot",
    );
    const task = await alice.ok("POST", "/api/tasks", { title: "Pushed live" });
    await socket.next("task", (m) => m.type === "task.upserted" && m.task.id === task.id);
    await alice.ok("POST", `/api/tasks/${task.id}/complete`);
    const { hype } = await socket.next("hype", (m) => m.type === "hype" && m.hype.message);
    const { turn } = await socket.next("turn", (m) => m.type === "turn.logged");
    assert(hype.taskId === task.id && hype.source === source, JSON.stringify(hype));
    assert(turn.outcome === (source === "ai" ? "ok" : "error"), JSON.stringify(turn));
    return `${hype.source}: ${hype.message}`;
  });
  socket.close();

  // Around the kill: bob's nudge falls due while the server is down and carol's after it is back. Alice's celebration
  // is being written at that moment (on alchemy, where the stand-in is slow enough to be sure of it).
  const [bobTimer, carolTimer] = await Promise.all([bob.onlyTimer(5), carol.onlyTimer(20)]);
  const task = await alice.ok("POST", "/api/tasks", { title: "Survive a crash" });
  await alice.ok("POST", `/api/tasks/${task.id}/complete`);
  const taskHypes = async () =>
    (await alice.snapshot()).hypes.filter((hype) => hype.taskId === task.id);
  if (source === "ai")
    assert((await taskHypes())[0].message === null, "the server must die before the model answers");
  host.kill();
  await sleep(Math.max(0, bobTimer.nextFireAt + 1_000 - Date.now()));
  await check("the killed server is really down", async () => {
    const down = await fetch(`${base}/api/health`).then(
      () => false,
      () => true,
    );
    assert(down, "still serving after the kill");
  });
  await host.start();
  // Nobody asks for these workspaces until everything must be there: only their alarms may wake them.
  await sleep(Math.max(carolTimer.nextFireAt, Date.now()) + MODEL_DELAY_MS + 5_000 - Date.now());
  const firstTouch = Date.now();
  const written = async (client, trigger, runId) => {
    const { turns } = await client.ok("GET", "/api/turns");
    const run = turns.filter((turn) => turn.trigger === trigger && turn.runId === runId);
    assert(run.length === 1, `${runId} logged ${run.length} times: ${JSON.stringify(turns)}`);
    assert(run[0].at < firstTouch, `${runId} was only written once a request woke the object`);
    return run[0].at;
  };
  await check("a text the crash interrupted is written after the restart, once", async () => {
    const hypes = await taskHypes();
    assert(hypes.length === 1 && hypes[0].message, JSON.stringify(hypes));
    await written(alice, "hype", `hype:${task.id}`);
  });
  for (const [name, client, timer] of [
    ["a nudge that fell due while the server was down still comes, once", bob, bobTimer],
    ["a nudge that falls due after the restart comes on time, once", carol, carolTimer],
  ])
    await check(name, async () => {
      const at = timer.nextFireAt;
      const nudges = (await client.snapshot()).nudges.filter((nudge) => nudge.firedAt === at);
      assert(nudges.length === 1, JSON.stringify(nudges));
      const writtenAt = await written(client, "nudge", `nudge:${timer.id}:${at}`);
      return `${writtenAt - at} ms after it was due`;
    });

  await check("ending the session writes a debrief and stops the timers", async () => {
    const ended = await bob.ok("POST", "/api/session/end");
    assert(ended.status === "ended" && ended.debriefSource === source, JSON.stringify(ended));
    const { timers } = await bob.snapshot();
    assert(
      timers.every((timer) => timer.nextFireAt === null),
      "timers must stop with the session",
    );
    return ended.debrief;
  });

  await check("a workspace that nobody used for long is deleted, the others are not", async () => {
    const used = await carol.ok("POST", "/api/tasks", { title: "Still here" });
    await sleep(Math.max(0, daveLeft + LIFETIME_MS + 3_000 - Date.now()));
    const has = async (client, title) =>
      (await client.snapshot()).tasks.some((task) => task.title === title);
    assert(await has(carol, used.title), "carol's workspace is gone");
    assert(!(await has(dave, "Never came back")), "dave's workspace is still there");
    // His cookie still works, for a new one.
    await dave.ok("POST", "/api/tasks", { title: "Back after all" });
    assert(await has(dave, "Back after all"), "the new workspace does not work");
  });
} catch (error) {
  results.push(false);
  console.log(`FAIL setup: ${error?.stack ?? error}`);
} finally {
  if (results.includes(false)) console.log(`--- server log\n${host.log().slice(-6_000)}`);
  host.remove();
  groq.close();
}

console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed on ${hostName}`);
process.exit(results.every(Boolean) ? 0 : 1);
