const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const assets = path.resolve(__dirname, "../../src/agents_web");
const read = name => fs.readFileSync(path.join(assets, name), "utf8");
const html = read("index.html").replace('<script id="browser-app"',
  '<script type="importmap">{"imports":{"/session-tools.js":"/pinned-tools.js"}}</script><script id="browser-app"');
const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const threads = ["Field notes", "Release notes"].map((name, index) => ({
  id: id(index + 1), name, cwd: "/project", historyMode: "paginated", status: { type: "idle" }, canAcceptDirectInput: true,
}));
function turn(thread) {
  return { id: thread.id, status: "completed", itemsView: "full",
    items: [{ type: "userMessage", id: "prompt-" + thread.id, content: [{ type: "text", text: thread.name }] }] };
}

async function check(browser, fail) {
  const page = await browser.newPage();
  const requests = [], writes = [];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  try {
    await fixture(threads.map(t => t.id), ({ id, peer, method, params }) => {
      const send = result => peer.send(JSON.stringify({ id, result }));
      if (method === "thread/list")
        send({ data: params.sectionId || params.archived || params.sourceKinds?.length ? [] : threads, nextCursor: null });
      else if (method === "thread/resume" || method === "thread/read") {
        const thread = threads.find(t => t.id === params.threadId);
        send({ thread, initialTurnsPage: { data: [turn(thread)], nextCursor: null } });
      } else {
        if (method === "thread/fork" || method === "web/thread/revert" || method === "turn/start") writes.push(method);
        return false;
      }
      return true;
    })(page);
    await page.route(url => url.pathname === "/", route => route.fulfill({ contentType: "text/html", body: html }));
    await page.route("**/pinned-tools.js*", async route => {
      requests.push(new URL(route.request().url()).search);
      if (requests.length === 1) {
        await held;
        if (fail) return route.abort();
      }
      await route.fulfill({ contentType: "text/javascript",
        body: read("session-tools.js") + "\nwindow.sessionToolsEvaluated = true;" });
    });
    const open = async () => {
      await page.getByRole("button", { name: "Session actions", exact: true }).click();
      await page.getByRole("menuitem", { name: "Roll back session…", exact: true }).click();
    };
    await page.goto(origin + "/#token=test");
    const row = thread => page.locator('.session-row[data-thread-id="' + thread.id + '"]');
    await row(threads[0]).click();
    await expect(page.locator("#conversation-title")).toHaveText(threads[0].name);
    if (!fail) {
      await page.getByRole("button", { name: "Session actions", exact: true }).click();
      await page.getByRole("menuitem", { name: "Review recovery points…", exact: true }).click();
      const review = page.getByRole("dialog", { name: "Review recovery points", exact: true });
      await expect(review.getByLabel("First turn to exclude")).toHaveValue(threads[0].id);
      await review.getByRole("button", { name: "Cancel", exact: true }).click();
    }
    assert.deepEqual(requests, []);
    await open();
    const modal = page.getByRole("dialog", { name: "Choose a checkpoint", exact: true });
    const cancel = modal.getByRole("button", { name: "Cancel", exact: true });
    await expect(modal.getByRole("status")).toHaveText("Loading controls…");
    await expect(cancel).toBeFocused();
    if (fail) {
      release();
      await expect(modal.getByRole("status")).toHaveText("Could not load these controls.");
      await modal.getByRole("button", { name: "Retry", exact: true }).click();
    } else {
      await cancel.press("Escape");
      await expect(modal).toBeHidden();
      await page.locator("#back").click();
      await row(threads[1]).click();
      await expect(page.locator("#conversation-title")).toHaveText(threads[1].name);
      release();
      await page.waitForFunction(() => window.sessionToolsEvaluated);
      await expect(modal).toBeHidden();
      await open();
    }
    await expect(modal.getByRole("combobox")).toHaveValue(threads[fail ? 0 : 1].id);
    await modal.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("button", { name: "Session actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Background commands", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Background commands" }).getByRole("button", { name: "Close", exact: true })).toBeVisible();
    assert.deepEqual(requests, fail ? ["", "?retry=1"] : [""]);
    assert.deepEqual(writes, []);
  } finally {
    release();
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    await check(browser, false);
    await check(browser, true);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
