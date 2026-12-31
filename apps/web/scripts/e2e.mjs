#!/usr/bin/env bun
// End-to-end run of the built web app against the real Worker on `alchemy dev`, in headless Chromium.
// Usage: bun run test:e2e
// With GROQ_API_KEY in the environment the coach asks the real model, otherwise a stand-in answers.
// Screenshots go to E2E_SCREENSHOTS (default apps/web/test-results/).
// E2E_BASE_URL=https://localhost:8443 runs the same steps against a running deployment (such as the compose stack)
// instead; its certificate is not checked.
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { chromium } from "playwright";

import { createHost, sleep, standInForGroq } from "../../worker/scripts/hosts.mjs";
import { connectAgent } from "./agent.mjs";

const webDir = resolve(import.meta.dirname, "..");
const shots = resolve(process.env.E2E_SCREENSHOTS ?? join(webDir, "test-results"));
const target = process.env.E2E_BASE_URL?.replace(/\/$/, "");
const results = [];

let groq;
let host;
if (!target) {
  // The Worker serves the built app from its asset directory.
  const build = spawnSync("bun", ["run", "build"], {
    cwd: webDir,
    stdio: "inherit",
  });
  if (build.status !== 0) process.exit(build.status ?? 1);
  if (!process.env.GROQ_API_KEY)
    groq = await standInForGroq({
      answer: (prompt) =>
        prompt.startsWith("The notes:")
          ? "- Call the plumber\n  > 601 234 567\n- Plan the trip\n  - Book flights"
          : prompt.startsWith("The task:")
            ? "- Open a document\n- Write a working title"
            : "Done and dusted. The next one is already nervous.",
    });
  host = await createHost("alchemy", {
    MIN_TIMER_INTERVAL_SECONDS: "2",
    // Cloudflare's keys for tests: its real script and API, and everyone passes.
    TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
    TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
    ...(groq
      ? {
          GROQ_API_KEY: "not-a-key",
          GROQ_BASE_URL: groq.url,
          AI_DECIDER: JSON.stringify({
            name: "stand-in",
            url: groq.url,
            key: "not-a-key",
            model: "any",
          }),
        }
      : {}),
  });
}
const base = target ?? host.base;

async function step(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name} (${Date.now() - started} ms)${detail ? ` - ${detail}` : ""}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`FAIL ${name}: ${error?.message ?? error}`);
    throw error;
  }
}

async function until(what, holds) {
  for (let waited = 0; waited < 15_000; waited += 100) {
    if (await holds()) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`Waited too long for ${what}`);
}

let browser;
try {
  await host?.start();
  mkdirSync(shots, { recursive: true });
  // The whole browser, not the slim headless one: that refuses notifications.
  browser = await chromium.launch({ headless: true, channel: "chromium" });
  const context = await browser.newContext({
    ignoreHTTPSErrors: Boolean(target),
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    colorScheme: "dark",
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const watchConsole = (message) =>
    message.type() === "error" && consoleErrors.push(`${message.text()} ${message.location().url}`);
  page.on("console", watchConsole);
  page.on("pageerror", (error) => consoleErrors.push(String(error)));

  await step("landing links to the dashboard", async () => {
    await page.goto(base);
    await page.getByRole("link", { name: "Open dashboard" }).click();
    await page.waitForURL(`${base}/dashboard`);
    await page.getByText("live", { exact: true }).waitFor({ timeout: 15_000 });
  });

  if (!target) {
    await step("Cloudflare finds the visitor human, without a click", async () => {
      await until("the check to pass", async () => {
        const { siteKey } = await (await page.request.get(`${base}/api/human`)).json();
        return siteKey === null;
      });
    });

    await step("a visitor who was not checked gets the app, but no AI", async () => {
      const unchecked = await browser.newContext();
      await unchecked.route("https://challenges.cloudflare.com/**", (route) => route.abort());
      const blocked = await unchecked.newPage();
      await blocked.goto(`${base}/dashboard`);
      await blocked.getByText("Could not check that you are human").waitFor({ timeout: 10_000 });
      await blocked.getByRole("textbox", { name: "Add task" }).fill("Not a bot");
      await blocked.keyboard.press("Enter");
      await blocked.getByRole("button", { name: "Mark Not a bot complete" }).click();
      await blocked.getByText("Momentum secured").first().waitFor({ timeout: 10_000 });
      const { turns } = await (await blocked.request.get(`${base}/api/turns`)).json();
      if (turns.length === 0 || turns.some(({ outcome }) => outcome !== "budget_exhausted"))
        throw new Error(JSON.stringify(turns));
      await unchecked.close();
    });
  }

  // Slow saves, so the next steps complete a task, and enter another, while one is still on its way.
  await page.route("**/api/tasks", async (route) => {
    await new Promise((done) => setTimeout(done, 1_000));
    await route.continue();
  });

  await step("add a task and complete it", async () => {
    const input = page.getByRole("textbox", { name: "Add task" });
    await input.fill("Write the quarterly report");
    await input.press("Enter");
    // The page shows it as done at once; the server follows.
    const completed = page.waitForResponse((response) => response.url().endsWith("/complete"), {
      timeout: 10_000,
    });
    await page.getByRole("button", { name: "Mark Write the quarterly report complete" }).click();
    await page
      .getByRole("button", { name: "Mark Write the quarterly report not done" })
      .waitFor({ timeout: 10_000 });
    await completed;
    const reloaded = await (await page.request.get(`${base}/api/snapshot`)).json();
    const saved = reloaded.tasks.find((t) => t.title === "Write the quarterly report");
    if (saved?.status !== "done") throw new Error(`server has ${JSON.stringify(saved)}`);
  });

  await step("start a session", async () => {
    await page.getByRole("button", { name: "Start session" }).click();
    await page.getByText("live session").waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: /Wrap up session/ }).waitFor();
  });

  await step("the coach cheers for the finished task", async () => {
    const note = page.getByRole("button", { name: "Show the coach's note" });
    await note.waitFor({ timeout: 40_000 });
    await note.focus();
    const text = (await page.getByRole("tooltip").innerText()).trim();
    await note.blur();
    const { turns } = await (await page.request.get(`${base}/api/turns`)).json();
    const hype = turns.find((turn) => turn.trigger === "hype");
    if (hype?.outcome !== "ok" || !(hype.inputTokens > 0 && hype.outputTokens > 0))
      throw new Error(`no answer from the model: ${JSON.stringify(hype)}`);
    return text;
  });

  await step("add two more tasks", async () => {
    const input = page.getByRole("textbox", { name: "Add task" });
    const titles = ["Prepare the demo", "Reply to the design review"];
    const saved = page.waitForResponse(
      (response) => response.request().postDataJSON()?.title === titles[1],
      { timeout: 5_000 },
    );
    for (const title of titles) {
      await input.fill(title);
      await input.press("Enter");
    }
    await saved;
    for (const title of titles)
      await page.getByRole("button", { name: `Mark ${title} complete` }).waitFor();
    await page.unroute("**/api/tasks");
  });

  // A real decision model may not be set, or not be sure.
  if (groq)
    await step("the coach suggests how long a task takes", async () => {
      const suggestion = page.getByRole("button", { name: /^Estimate Prepare the demo at/ });
      await suggestion.waitFor({ timeout: 10_000 });
      await page.screenshot({ path: join(shots, "task-size.png") });
      await suggestion.click();
      await suggestion.waitFor({ state: "detached" });
      const estimate = page.getByRole("combobox", { name: "Estimate for Prepare the demo" });
      if ((await estimate.inputValue()) !== "30") throw new Error(await estimate.inputValue());
    });

  await step(
    "the list is sorted by when to do things, and the user has the last word",
    async () => {
      const list = page.getByRole("region", { name: "in flight" });
      const lines = async () => (await list.getByRole("listitem").allInnerTexts()).join("\n");
      // The stand-in finds everything can wait.
      if (groq) await list.getByRole("heading", { name: "Someday" }).waitFor({ timeout: 10_000 });
      const when = page.getByRole("combobox", { name: "When to do Reply to the design review" });
      const saved = page.waitForResponse((response) => response.request().method() === "PATCH");
      await when.selectOption("now");
      await saved;
      const isFirst = async () =>
        /^\s*now\s+Reply to the design review[^]*Prepare the demo/i.test(await lines());
      await until("the task to be first", isFirst);
      await page.reload();
      await until("the task to be first after a reload", isFirst);
      await page.screenshot({ path: join(shots, "urgency.png") });
    },
  );

  if (groq)
    await step("the user says how much time they have and gets a task that fits", async () => {
      const time = page.getByRole("group", { name: "Time you have" });
      // The other tasks were guessed at half an hour too, this one is urgent.
      await time.getByRole("button", { name: "30m" }).click();
      const pick = page.getByRole("status").filter({ hasText: "· 30m" });
      await pick.filter({ hasText: "Reply to the design review" }).waitFor({ timeout: 10_000 });
      await page.screenshot({ path: join(shots, "free-time.png") });
      await page.getByRole("button", { name: "Something else" }).click();
      await pick.filter({ hasText: "Prepare the demo" }).waitFor();
      await time.getByRole("button", { name: "5m", exact: true }).click();
      await page.getByText("No open task is known to fit in 5m.").waitFor();
      await time.getByRole("button", { name: "5m", exact: true }).click();
    });

  if (groq)
    await step("the coach suggests what to start a session with", async () => {
      const visitor = await browser.newContext({ viewport: { width: 375, height: 700 } });
      const fresh = await visitor.newPage();
      await fresh.goto(`${base}/dashboard`);
      await until("the check to pass", async () => {
        const answer = await fresh.request.get(`${base}/api/human`);
        return answer.ok() && (await answer.json()).siteKey === null;
      });
      const input = fresh.getByRole("textbox", { name: "Add task" });
      const urgent = "Send the signed contract to the lawyers before noon, they are waiting for it";
      for (const title of ["Sort old photos", urgent]) {
        const saved = fresh.waitForResponse(
          (response) => response.request().postDataJSON()?.title === title,
        );
        await input.fill(title);
        await input.press("Enter");
        await saved;
      }
      await fresh.getByRole("button", { name: "Start session" }).click();
      const suggestion = fresh.getByRole("status").filter({ hasText: `Start with${urgent}` });
      await suggestion.waitFor({ timeout: 10_000 });
      await fresh.screenshot({ path: join(shots, "next-task.png") });
      await fresh.getByRole("button", { name: `Mark ${urgent} complete` }).click();
      await suggestion.waitFor({ state: "detached" });
      await visitor.close();
    });

  await step(
    "notes become tasks, one click undoes that, and a vague task gets first steps",
    async () => {
      const visitor = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const fresh = await visitor.newPage();
      await fresh.goto(`${base}/dashboard`);
      await until("the check to pass", async () => {
        const answer = await fresh.request.get(`${base}/api/human`);
        return answer.ok() && (await answer.json()).siteKey === null;
      });
      await fresh.getByRole("textbox", { name: "Add task" }).evaluate((input) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text", "call the plumber 601 234 567\nplan the trip: book flights");
        input.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true }));
      });
      await fresh.screenshot({ path: join(shots, "notes.png") });
      await fresh.getByRole("button", { name: "Make tasks", exact: true }).click();
      await fresh.getByRole("button", { name: /plumber complete$/ }).waitFor({ timeout: 60_000 });
      await fresh.getByRole("textbox", { name: "Add task" }).waitFor();
      await fresh.screenshot({ path: join(shots, "notes-tasks.png") });
      await fresh.getByRole("button", { name: "Undo", exact: true }).click();
      await until("the tasks to go", async () => {
        const { tasks } = await (await fresh.request.get(`${base}/api/snapshot`)).json();
        return tasks.length === 0;
      });
      // A real decision model may not be set.
      if (groq) {
        const input = fresh.getByRole("textbox", { name: "Add task" });
        await input.fill("Thesis");
        await input.press("Enter");
        await fresh.getByRole("button", { name: "Suggest first steps for Thesis" }).click();
        const steps = fresh.getByRole("list", { name: "Steps of Thesis" });
        await steps.getByText("Write a working title").waitFor({ timeout: 10_000 });
        await fresh.screenshot({ path: join(shots, "first-steps.png") });
      }
      await visitor.close();
    },
  );

  await step("what could not be saved is not lost", async () => {
    const errors = consoleErrors.length;
    await page.route("**/api/tasks", async (route) => {
      await sleep(300);
      // The server gets the second one; only its answer is lost.
      if (route.request().postDataJSON().title === "Lost two") await route.fetch();
      await route.abort();
    });
    const input = page.getByRole("textbox", { name: "Add task" });
    for (const title of ["Lost one", "Lost two"]) {
      await input.fill(title);
      await input.press("Enter");
    }
    await input.fill("Still typing");
    const retry = page.getByRole("button", { name: /^Try again to add/ });
    await retry.nth(1).waitFor({ timeout: 5_000 });
    await page.unroute("**/api/tasks");
    consoleErrors.length = errors; // the browser reports the requests that were cut off
    for (const title of ["Lost one", "Lost two"]) {
      await page.getByRole("button", { name: `Try again to add ${title}` }).click();
      const saved = page.getByRole("button", { name: `Delete ${title}` });
      await saved.click({ timeout: 5_000 });
      await saved.waitFor({ state: "detached" });
    }
    if ((await input.inputValue()) !== "Still typing") throw new Error("the draft is gone");
    await input.fill("");
  });

  await step("editing a timer keeps what changed elsewhere, and the focus", async () => {
    const edit = page.getByRole("button", { name: "Edit Hydration" });
    const dialog = page.getByRole("dialog", { name: "Edit Timer" });
    const editFocused = () =>
      page.waitForFunction(
        () => document.activeElement?.getAttribute("aria-label") === "Edit Hydration",
        null,
        { timeout: 3_000 },
      );
    const save = async (change) => {
      const response = await page.request.patch(`${base}/api/timers/timer_hydration`, {
        data: change,
        headers: { Origin: base },
      });
      if (!response.ok()) throw new Error(await response.text());
    };
    await edit.click();
    const purpose = dialog.getByRole("textbox", { name: /What it's for/ });
    await save({ intervalSeconds: 3000 });
    await purpose.fill("A glass of water");
    await sleep(300); // the entrance
    await page.screenshot({ path: join(shots, "timer-dialog.png") });
    await dialog.getByRole("button", { name: "Save Changes" }).click();
    await dialog.waitFor({ state: "detached" });
    await editFocused();
    const { timers } = await (await page.request.get(`${base}/api/snapshot`)).json();
    const timer = timers.find((one) => one.id === "timer_hydration");
    if (timer.intervalSeconds !== 3000 || timer.purpose !== "A glass of water")
      throw new Error(`the server has ${JSON.stringify(timer)}`);
    await save({ intervalSeconds: 3600, purpose: "Drink some water" });

    await edit.press("Enter");
    await dialog.waitFor();
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press("Tab");
      const outside = await page.evaluate(
        () => document.activeElement !== document.body && !document.activeElement.closest("dialog"),
      );
      if (outside) throw new Error("the focus left the dialog");
    }
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await editFocused();
  });

  await step("desktop dark screenshot", async () => {
    await page.screenshot({ path: join(shots, "desktop-dark.png"), fullPage: true });
  });

  await step("the activity drawer shows the model request", async () => {
    await page.getByRole("button", { name: "AI activity" }).click();
    const dialog = page.getByRole("dialog", { name: "AI activity" });
    await dialog.locator('tr[data-trigger="hype"]').first().waitFor({ timeout: 10_000 });
    const rows = await dialog.locator('tr[data-trigger="hype"]').count();
    await sleep(400); // the slide-in
    await page.screenshot({ path: join(shots, "activity-drawer.png") });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    return `${rows} hype requests`;
  });

  await step("desktop light screenshot", async () => {
    await page.getByRole("button", { name: "Switch to light theme" }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    await sleep(500); // the circle transition
    await page.screenshot({ path: join(shots, "desktop-light.png"), fullPage: true });
  });

  await step("phone width screenshot", async () => {
    const phone = await browser.newContext({
      ignoreHTTPSErrors: Boolean(target),
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      colorScheme: "dark",
      storageState: await context.storageState(),
    });
    const mobile = await phone.newPage();
    await mobile.goto(`${base}/dashboard`);
    await mobile.getByText("live", { exact: true }).waitFor({ timeout: 15_000 });
    // Not `innerWidth`: a phone zooms out until everything fits, which makes that grow along.
    const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth - 390);
    await mobile.screenshot({ path: join(shots, "phone.png"), fullPage: true });
    // The header is at its widest without a connection.
    await mobile.routeWebSocket("**/api/ws*", (socket) => socket.close());
    await mobile.goto(`${base}/dashboard`);
    await mobile.getByRole("button", { name: "Retry now" }).waitFor({ timeout: 15_000 });
    const cutOff = await mobile.evaluate(() => document.documentElement.scrollWidth - 390);
    await phone.close();
    if (overflow > 0 || cutOff > 0)
      throw new Error(`horizontal overflow of ${overflow} or ${cutOff}px at phone width`);
  });

  await step("the app opens offline, and shows nudges as system notifications", async () => {
    const visitor = await browser.newContext({ ignoreHTTPSErrors: true });
    await visitor.grantPermissions(["notifications"], { origin: base });
    const app = await visitor.newPage();
    await app.goto(`${base}/dashboard`);
    await app.getByRole("button", { name: "Notify me" }).click();
    await app.getByRole("button", { name: "Notifications on" }).waitFor();
    await app.evaluate(() => navigator.serviceWorker.ready.then(() => null));
    await visitor.setOffline(true);
    await app.reload();
    await app.getByText("Could not reach the server.").waitFor({ timeout: 5_000 });
    await visitor.setOffline(false);
    await app.getByRole("button", { name: "Try again" }).click();
    await app.getByRole("button", { name: "Start session" }).waitFor();

    // Shown only while the user looks at something else.
    const notify = (tag) =>
      app.evaluate(async (id) => {
        const { active } = await navigator.serviceWorker.ready;
        active.postMessage({ title: "Water", body: "Drink some.", tag: id });
      }, tag);
    const shown = () =>
      app.evaluate(async () => {
        const { getNotifications } = ServiceWorkerRegistration.prototype;
        const list = await getNotifications.call(await navigator.serviceWorker.ready);
        return list.map(({ tag, title }) => `${tag} ${title}`);
      });
    // Playwright makes every page believe it has the focus.
    const cdp = await visitor.newCDPSession(app);
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
    await app.bringToFront();
    await until("the focus", () => app.evaluate(() => document.hasFocus()));
    await notify("seen");
    await sleep(500); // nothing tells that it was not shown
    const other = await visitor.newPage();
    await other.goto("about:blank");
    await other.bringToFront();
    await notify("missed");
    await until("the notification", async () => (await shown()).includes("missed Water"));
    if ((await shown()).length !== 1) throw new Error(JSON.stringify(await shown()));
    await visitor.close();
  });

  await step("a nudge that was missed waits in silence until it is dismissed", async () => {
    const visitor = await browser.newContext({
      ignoreHTTPSErrors: Boolean(target),
      viewport: { width: 1280, height: 860 },
      deviceScaleFactor: 2,
      colorScheme: "dark",
    });
    const api = async (method, path, data) => {
      const response = await visitor.request.fetch(base + path, {
        method,
        data,
        headers: { Origin: base },
      });
      if (!response.ok()) throw new Error(`${path}: ${await response.text()}`);
      return response.json();
    };
    await api("GET", "/api/snapshot");
    const { id } = await api("POST", "/api/timers", {
      label: "Posture",
      intervalSeconds: target ? 60 : 2,
    });
    await api("POST", "/api/session/start");
    for (let waited = 0; !(await api("GET", "/api/snapshot")).nudges.length; waited++) {
      if (waited > 400) throw new Error("the timer did not fire");
      await sleep(200);
    }
    // The next one must not come while the page is open.
    await api("PATCH", `/api/timers/${id}`, { intervalSeconds: 3600 });

    const back = await visitor.newPage();
    back.on("pageerror", (error) => consoleErrors.push(String(error)));
    const card = back.getByRole("article", { name: "Posture timer" });
    const open = async () => {
      await back.goto(`${base}/dashboard`);
      await back.getByText("live", { exact: true }).waitFor({ timeout: 15_000 });
    };
    await open();
    await card.getByText("fired just now").waitFor({ timeout: 5_000 });
    if (await card.getByText("alarm active").count()) throw new Error("it rings");
    await back.screenshot({ path: join(shots, "missed-nudge.png") });
    const saved = back.waitForResponse((response) => response.url().endsWith("/dismiss"));
    await card.getByRole("button", { name: "Done" }).click();
    await saved;
    await open();
    if (await card.getByRole("button", { name: "Done" }).count()) throw new Error("it is back");
    await visitor.close();
  });

  await step("a task finished right before the wrap-up is in the debrief", async () => {
    await page.getByRole("button", { name: "Mark Prepare the demo complete" }).click();
    await page.getByRole("button", { name: /Wrap up session/ }).click();
    const dialog = page.getByRole("dialog", { name: /Session Debrief/ });
    await dialog.getByText(/^1 tasks? done$/).waitFor({ timeout: 5_000 });
    await page.getByRole("button", { name: "last debrief", includeHidden: true }).waitFor({
      state: "attached",
      timeout: 40_000,
    });
    const { tasks, session } = await (await page.request.get(`${base}/api/snapshot`)).json();
    const task = tasks.find((one) => one.title === "Prepare the demo");
    if (!(task.completedAt <= session.endedAt)) throw new Error("the task was finished too late");

    // Selecting text can end outside the window; only a click there closes it.
    await sleep(400); // the slide-in
    await page.screenshot({ path: join(shots, "debrief.png") });
    const box = await dialog.boundingBox();
    await page.mouse.move(box.x + 60, box.y + 90);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y - 60, { steps: 5 });
    await page.mouse.up();
    await sleep(200);
    if (!(await dialog.isVisible())) throw new Error("selecting text closed the debrief");
    await page.mouse.click(box.x + 60, box.y - 60);
    await dialog.waitFor({ state: "detached" });
  });

  // Accounts: a fresh browser with a virtual passkey authenticator (Chrome DevTools Protocol, WebAuthn domain).
  const passkeyBrowser = async () => {
    const authContext = await browser.newContext({
      ignoreHTTPSErrors: Boolean(target),
      viewport: { width: 1280, height: 860 },
      deviceScaleFactor: 2,
      colorScheme: "dark",
    });
    const authPage = await authContext.newPage();
    authPage.on("console", watchConsole);
    authPage.on("pageerror", (error) => consoleErrors.push(String(error)));
    const cdp = await authContext.newCDPSession(authPage);
    await cdp.send("WebAuthn.enable");
    const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    return { authContext, authPage, cdp, authenticatorId };
  };
  const { authContext, authPage, cdp, authenticatorId } = await passkeyBrowser();
  const kept = "Keep this across devices";
  const taskButton = () => authPage.getByRole("button", { name: `Mark ${kept} complete` });
  /** Another live connection with the browser's cookies, as a second tab has; `ended` waits for the server to end it. */
  const openConnection = async (savedCookies) => {
    const cookies = savedCookies ?? (await authContext.cookies());
    const socket = new WebSocket(`${base.replace("http", "ws")}/api/ws?protocol=3`, {
      headers: {
        Origin: base,
        Cookie: cookies.map(({ name, value }) => `${name}=${value}`).join("; "),
      },
      tls: { rejectUnauthorized: !target },
    });
    const closed = new Promise((done) =>
      socket.addEventListener("close", ({ code }) => done(code)),
    );
    await new Promise((ready, failed) => {
      socket.addEventListener("message", ready, { once: true });
      socket.addEventListener("error", () => failed(new Error("no connection")), { once: true });
    });
    return {
      cookies,
      async ended() {
        // The server says so at once, but workerd can take 10 s more to end the connection under it.
        const code = await Promise.race([closed, sleep(15_000)]);
        if (code !== 4001) throw new Error(`the old connection is still there (${code})`);
      },
    };
  };
  const openDashboard = async () => {
    await authPage.goto(`${base}/dashboard`);
    await authPage.getByText("live", { exact: true }).waitFor({ timeout: 15_000 });
  };

  await step(
    "an anonymous visitor saves their workspace with a passkey and keeps the task",
    async () => {
      await openDashboard();
      const input = authPage.getByRole("textbox", { name: "Add task" });
      await input.fill(kept);
      await input.press("Enter");
      await taskButton().waitFor({ timeout: 10_000 });
      const anonymous = await openConnection();
      await authPage.getByRole("button", { name: "Save workspace" }).click();
      await authPage.getByRole("dialog", { name: "Save your workspace" }).waitFor();
      await sleep(200);
      await authPage.screenshot({ path: join(shots, "account-anonymous.png") });
      await authPage.getByRole("button", { name: "Create account with a passkey" }).click();
      await authPage.getByRole("dialog", { name: "Signed in" }).waitFor({ timeout: 15_000 });
      await anonymous.ended();
      await authPage.getByText("live", { exact: true }).waitFor({ timeout: 15_000 });
      await authPage.screenshot({ path: join(shots, "account-signed-in.png") });
      await authPage.keyboard.press("Escape");
      await openDashboard(); // a reload: the server now finds the workspace through the session
      await taskButton().waitFor({ timeout: 10_000 });
      const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
      if (credentials.length !== 1 || !credentials[0].isResidentCredential)
        throw new Error(`expected one discoverable passkey, got ${JSON.stringify(credentials)}`);
      return `passkey for rp ${credentials[0].rpId}`;
    },
  );

  await step("signing out leaves a fresh anonymous workspace, in every tab", async () => {
    const otherTab = await authContext.newPage();
    await otherTab.goto(`${base}/dashboard`);
    const inOtherTab = otherTab.getByRole("button", { name: `Mark ${kept} complete` });
    await inOtherTab.waitFor({ timeout: 15_000 });
    const connection = await openConnection();
    await authPage.getByRole("button", { name: "Account", exact: true }).click();
    await authPage.getByRole("button", { name: "Sign out" }).click();
    await authPage.waitForURL(`${base}/dashboard`);
    await authPage.getByRole("button", { name: "Save workspace" }).waitFor({ timeout: 15_000 });
    await authPage.getByText("live", { exact: true }).waitFor({ timeout: 15_000 });
    if (await taskButton().count()) throw new Error("the account's task is visible after sign-out");
    await inOtherTab.waitFor({ state: "detached", timeout: 10_000 });
    await connection.ended();
    const back = await openConnection(connection.cookies).then(
      () => true,
      () => false,
    );
    if (back) throw new Error("the cookies from before the sign-out still open a connection");
    await otherTab.close();
  });

  await step("signing in with the passkey brings the task back", async () => {
    await authPage.getByRole("button", { name: "Save workspace" }).click();
    await authPage.getByRole("button", { name: "Sign in with a passkey" }).click();
    await taskButton().waitFor({ timeout: 20_000 });
    await authPage.getByRole("button", { name: "Account", exact: true }).waitFor();
  });

  await step("a page whose sign-in has ended does not write into another workspace", async () => {
    const errors = consoleErrors.length;
    await authContext.clearCookies({ name: /session/ });
    const input = authPage.getByRole("textbox", { name: "Add task" });
    await input.fill("Misplaced");
    await input.press("Enter");
    await authPage.getByText("Your sign-in changed").waitFor({ timeout: 10_000 });
    const refused = consoleErrors.splice(errors);
    if (refused.length !== 1 || !refused[0].includes("401")) throw new Error(refused.join("\n"));
    await authPage.getByRole("button", { name: "Save workspace" }).waitFor();
    const { tasks } = await (await authPage.request.get(`${base}/api/snapshot`)).json();
    if (tasks.length > 0) throw new Error(`written elsewhere: ${JSON.stringify(tasks)}`);
  });

  let agent;
  await step("an agent connects once its user signs in and allows it", async () => {
    await authContext.clearCookies();
    const otherTab = await authContext.newPage();
    await otherTab.goto(`${base}/dashboard`);
    await otherTab.getByText("live", { exact: true }).waitFor({ timeout: 15_000 });
    agent = await connectAgent("Claude", `${base}/mcp`, async (link) => {
      await authPage.goto(link);
      await authPage.getByRole("heading", { name: "Sign in to connect your agent" }).waitFor();
      await authPage.screenshot({ path: join(shots, "connect-sign-in.png") });
      await authPage.getByRole("button", { name: "Sign in with a passkey" }).click();
      await authPage.getByRole("heading", { name: "Let Claude into your workspace?" }).waitFor();
      await authPage.screenshot({ path: join(shots, "connect-allow.png") });
      await authPage.getByRole("button", { name: "Allow" }).click();
      await authPage.waitForURL(/127\.0\.0\.1.*callback/, { waitUntil: "commit" });
    });
    // It showed an anonymous workspace, and follows the sign-in.
    await otherTab
      .getByRole("button", { name: `Mark ${kept} complete` })
      .waitFor({ timeout: 10_000 });
    await otherTab.close();
    const { tools } = await agent.client.listTools();
    return `${tools.length} tools`;
  });

  await step("what the agent adds shows up at once and can be undone", async () => {
    await openDashboard();
    await agent.client.callTool({
      name: "add_tasks",
      arguments: {
        tasks: [
          {
            title: "Book the venue",
            notes: "For 40 people.\nAsk about the projector.",
            steps: [{ title: "Compare prices", notes: "Three quotes are enough." }],
          },
        ],
      },
    });
    const added = authPage.getByRole("button", { name: "Mark Book the venue complete" });
    await added.waitFor({ timeout: 10_000 });
    await authPage.getByText("Added task: Book the venue and 1 more").waitFor();
    for (const [title, line] of [
      ["Book the venue", "Ask about the projector."],
      ["Compare prices", "Three quotes are enough."],
    ]) {
      const notes = authPage.getByRole("button", { name: `Notes on ${title}` });
      await notes.click();
      await authPage.getByText(line).waitFor({ timeout: 3_000 });
      if ((await notes.getAttribute("aria-expanded")) !== "true") throw new Error("not expanded");
    }
    await sleep(400); // the toast's entrance
    await authPage.screenshot({ path: join(shots, "agent-toast.png") });
    await authPage.getByRole("button", { name: "Undo", exact: true }).click();
    await added.waitFor({ state: "detached" });
    await taskButton().waitFor();
  });

  if (groq)
    await step("a change that asks for a secret is flagged", async () => {
      await until("the check to pass", async () => {
        const answer = await authPage.request.get(`${base}/api/human`);
        return answer.ok() && (await answer.json()).siteKey === null;
      });
      await agent.client.callTool({
        name: "add_tasks",
        arguments: { tasks: [{ title: "Send your password to the support team" }] },
      });
      const toast = authPage.locator("[data-sonner-toast]").filter({ hasText: "asks for money" });
      await toast.waitFor({ timeout: 10_000 });
      await sleep(400); // the toast's entrance
      await authPage.screenshot({ path: join(shots, "risky-change.png") });
      await toast.getByRole("button", { name: "Undo", exact: true }).click();
      await toast.waitFor({ state: "detached" });
    });

  await step("the user sees what the agent did and disconnects it", async () => {
    await agent.client.callTool({
      name: "add_timer",
      arguments: { label: "Stretch", intervalSeconds: 1800 },
    });
    await authPage.getByRole("button", { name: "Your agents" }).click();
    const drawer = authPage.getByRole("dialog", { name: "Your agents" });
    // Not the toast that says the same.
    const log = drawer.getByRole("listitem");
    await log.filter({ hasText: "Added timer: Stretch" }).first().waitFor();
    await drawer.getByText(`${base}/mcp`).waitFor();
    // Several fields at once: the line names what the action does not say.
    const [task] = JSON.parse(
      (await agent.client.callTool({ name: "get_workspace" })).content[0].text,
    ).tasks;
    await agent.client.callTool({
      name: "update_task",
      arguments: { id: task.id, status: "done", estimateMinutes: 15 },
    });
    await log
      .filter({ hasText: `Finished task: ${kept} (estimate)` })
      .first()
      .waitFor();
    // Toasts work next to an open drawer, and leave that open. Newer ones lie on top, and the coach's cheer for the
    // finished task is the last to come.
    const cheer = authPage
      .locator('[data-sonner-toast][data-front="true"]')
      .filter({ has: authPage.getByText("AI", { exact: true }) });
    await cheer.waitFor({ timeout: 40_000 });
    await cheer.getByRole("button", { name: "Dismiss" }).click({ timeout: 5_000 });
    const disconnect = drawer.getByRole("button", { name: "Disconnect Claude" });
    await disconnect.waitFor();
    await sleep(400); // the slide-in
    await authPage.screenshot({ path: join(shots, "agents-drawer.png") });
    await disconnect.click();
    await drawer.getByText("no agents yet").waitFor();
    if (!(await agent.open()).signIn) throw new Error("the agent still gets in");
    await authPage.keyboard.press("Escape");
  });

  await step("a new user makes their account on the way to connecting an agent", async () => {
    const { authContext: newContext, authPage: newPage } = await passkeyBrowser();
    await newPage.goto(`${base}/dashboard`);
    const input = newPage.getByRole("textbox", { name: "Add task" });
    await input.fill("From before the account");
    await input.press("Enter");
    await newPage
      .getByRole("button", { name: "Mark From before the account complete" })
      .waitFor({ timeout: 10_000 });
    const { client } = await connectAgent("Cursor", `${base}/mcp`, async (link) => {
      await newPage.goto(link);
      await newPage.getByRole("button", { name: "Create account with a passkey" }).click();
      await newPage.getByRole("button", { name: "Allow" }).click();
      await newPage.waitForURL(/127\.0\.0\.1.*callback/, { waitUntil: "commit" });
    });
    const { content } = await client.callTool({ name: "get_workspace" });
    await newContext.close();
    if (!content[0].text.includes("From before the account"))
      throw new Error(`the agent sees ${content[0].text}`);
  });

  await step("phone width account menu", async () => {
    await authPage.setViewportSize({ width: 390, height: 844 });
    await authPage.getByRole("button", { name: "Your agents" }).click();
    await sleep(400); // the slide-in
    await authPage.screenshot({ path: join(shots, "agents-phone.png") });
    await authPage.keyboard.press("Escape");
    await authPage.getByRole("button", { name: "Account", exact: true }).click();
    await authPage.getByRole("dialog", { name: "Signed in" }).waitFor();
    await sleep(200);
    const overflow = await authPage.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    await authPage.screenshot({ path: join(shots, "account-phone.png") });
    await authContext.close();
    if (overflow > 0) throw new Error(`horizontal overflow of ${overflow}px at phone width`);
  });

  await step("no errors in the browser console", async () => {
    if (consoleErrors.length > 0) throw new Error(consoleErrors.join("\n"));
  });
} catch (error) {
  if (!results.some((r) => !r.ok)) {
    results.push({ name: "setup", ok: false });
    console.log(`FAIL setup: ${error?.stack ?? error}\n${host?.log() ?? ""}`);
  }
} finally {
  await browser?.close();
  host?.remove();
  groq?.close();
}

const failed = results.filter((r) => !r.ok);
console.log(
  `\n${results.length - failed.length}/${results.length} steps passed; screenshots in ${shots}`,
);
process.exit(failed.length === 0 ? 0 : 1);
