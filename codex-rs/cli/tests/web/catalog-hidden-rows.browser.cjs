const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser) {
  const page = await browser.newPage({
    viewport: { width: 320, height: 820 }, hasTouch: true, isMobile: true,
    locale: "en-US", timezoneId: "UTC",
  });
  const id = (i) => `f0000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
  const records = (start) => Array.from({ length: 3 }, (_, i) => ({
    id: id(start + i), name: "Notebook " + (start + i), source: "cli",
    historyMode: "paginated", canAcceptDirectInput: true,
    cwd: "/studio", status: { type: "idle" }, updatedAt: 100 - i,
  }));
  let rows = records(1), owner = "a".repeat(64), wakeAt = null, peer;
  const [first, status, wake] = rows.map((r) => r.id);
  const saved = { name: "Studio sessions", filter: "all", directory: "/studio", color: "", draftsWithAttachments: false };
  const box = page.locator("#query"), composer = page.locator("#message");
  const row = (id) => page.locator(`.session-row[data-thread-id="${id}"]`);
  const notify = (method, params) => peer.send(JSON.stringify({ method, params }));
  const settle = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  async function changeStatus(flags) {
    rows[1].status = flags ? { type: "active", activeFlags: flags } : { type: "idle" };
    notify("thread/status/changed", { threadId: status, status: rows[1].status });
    await settle();
  }
  async function changes() {
    return page.evaluate(() => window.rowChanges);
  }

  try {
    await page.addInitScript(() => localStorage.setItem("codex-duo-layout", "1"));
    await fixture([], (q) => {
      peer = q.peer;
      const { method, params } = q;
      const send = (result) => peer.send(JSON.stringify({ id: q.id, result }));
      if (method === "initialize") send({ userAgent: "codex/0.175.0" });
      else if (method === "web/catalogViews/owner") send({ owner });
      else if (method === "web/catalogViews/list") send({ owner, views: [saved], supportsNoColor: true });
      else if (method === "web/scheduledWakes")
        send({ wakes: wakeAt ? { [wake]: { atMs: wakeAt, unit: "fixture" } } : {} });
      else if (method === "thread/list") {
        const data = params.sectionId || params.archived || params.sourceKinds?.length ? [] :
          rows.filter((r) => (!params.cwd || params.cwd === r.cwd) &&
            (!params.includedThreadIds || params.includedThreadIds.includes(r.id)));
        send({ data, nextCursor: null, readStates: Object.fromEntries(data.filter((r) => r.readState).map((r) => [r.id, r.readState])) });
      } else if (method === "thread/read" || method === "thread/resume") {
        const thread = rows.find((r) => r.id === params.threadId);
        if (!thread) peer.send(JSON.stringify({ id: q.id, error: { code: -32602, message: "Session unavailable" } }));
        else send({ thread, initialTurnsPage: { data: [], nextCursor: null } });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await row(first).waitFor();
    await page.locator("#saved-views").tap();
    await page.getByRole("button", { name: saved.name, exact: true }).tap();
    await box.fill("Notebook");
    await row(first).tap();
    await composer.fill("Reading notes");
    assert.equal(await page.locator("#catalog").isVisible(), false);
    await page.evaluate(() => {
      window.rowChanges = 0;
      new MutationObserver((records) => { window.rowChanges += records.length; })
        .observe(document.getElementById("session-list"), { attributes: true, childList: true, subtree: true, characterData: true });
    });
    await changeStatus(["waitingOnApproval"]);
    rows[1].name = "Notebook awaiting review";
    rows[1].readState = { revision: "fixture-unread", firstUnread: { type: "turn", turnId: "pending" } };
    notify("thread/name/updated", { threadId: status, threadName: rows[1].name });
    notify("thread/readState/changed", { threadId: status, readState: rows[1].readState });
    wakeAt = Date.now() + 15 * 60_000;
    notify("account/updated", { reason: "workspaceRoutingReady" });
    await page.waitForFunction(() => document.querySelector('#session-activity [data-scope="attention"] .count').textContent === "1");
    await settle();
    assert.equal(await changes(), 0);
    assert(await page.evaluate(() => {
      const icon = document.getElementById("tab-icon");
      return icon.getAttribute("href") === icon.dataset.attention;
    }));

    await page.setViewportSize({ width: 900, height: 680 });
    await page.locator('#workspace[data-duo-mode="sessions-chat"] #catalog').waitFor();
    await row(status).getByText("awaiting review", { exact: false }).waitFor();
    assert.equal(await row(status).getAttribute("data-attention"), "approval");
    await row(status).locator(".unread-dot").waitFor();
    await row(wake).locator(".pill.scheduled").waitFor();
    assert(await changes() > 0);
    assert.equal(await box.inputValue(), "Notebook");
    const shown = await changes();
    await changeStatus(null);
    assert(await changes() > shown);

    await page.locator('#duo-layout [data-mode="chat-only"]').tap();
    await page.locator("#catalog").waitFor({ state: "hidden" });
    const hidden = await changes();
    await changeStatus(["waitingOnUserInput"]);
    assert.equal(await changes(), hidden);
    await page.setViewportSize({ width: 320, height: 820 });
    await page.locator("#back").tap();
    await row(status).waitFor();
    assert.equal(await row(status).getAttribute("data-attention"), "input");
    assert.equal(await box.inputValue(), "Notebook");
    await row(first).getByText("Draft", { exact: true }).waitFor();
    assert(await row(first).evaluate((node) => node === document.activeElement));
    await row(first).tap();
    assert.equal(await composer.inputValue(), "Reading notes");

    rows = records(101);
    owner = "b".repeat(64);
    notify("account/updated", {});
    await row(first).waitFor({ state: "detached" });
    await page.locator("#back").tap();
    await row(rows[0].id).waitFor();
    assert.equal(await box.inputValue(), "");
    assert.equal(await page.locator("#session-list .unread-dot").count(), 0);
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { await check(browser); } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
