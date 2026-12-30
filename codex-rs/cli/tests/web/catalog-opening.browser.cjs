const assert = require("node:assert/strict");
const { chromium, expect, webkit } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { backend } = require("./side-conversations.browser.cjs");

const id = "00000000-0000-4000-8000-000000000001";
const saved = "A saved reply with literal <markup> and enough words to show a clipped excerpt. ".repeat(6);
const other = "Reply from the live session";

async function verify(browser, mode) {
  const page = await browser.newPage();
  let peer, resume, resumes = 0, valid = true;
  const catalog = mode.startsWith("catalog");
  const row = { id, name: "Notebook", preview: "Opening <notes> from the catalog. ".repeat(14), source: "cli", cwd: "/work", updatedAt: 1,
    status: { type: "idle" }, historyMode: "legacy", canAcceptDirectInput: true };
  const last = text => ({ id: "turn", status: "completed", items: [{ type: "agentMessage", id: "reply", text }] });
  const turnPage = data => ({ data, nextCursor: null });
  try {
    await fixture([id], ({ peer: current, id: request, method, params }) => {
      peer = current;
      const send = result => peer.send(JSON.stringify({ id: request, result }));
      if (method === "initialize") send({ userAgent: "fixture/0.177.4" });
      else if (method === "thread/list") send(turnPage(valid && !params.sectionId && !params.sourceKinds?.length ? [row] : []));
      else if (method === "thread/turns/list") {
        if (!catalog) send(turnPage(valid ? [last(saved)] : []));
      }
      else if (method === "thread/resume") {
        resumes++;
        resume = () => send({ thread: row, initialTurnsPage: turnPage([last("Earlier line.\n\n".repeat(32) + other)]) });
      }
      else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=fixture");
    const item = page.locator(`.session-row[data-thread-id="${id}"]`);
    if (catalog) await expect(item).toHaveAttribute("aria-haspopup", "menu");
    else await expect(item).toContainText("A saved reply");
    const catalogRow = await item.elementHandle();
    await item.press("Enter");
    const preview = page.locator("#opening-message"), input = page.locator("#message");
    await expect(preview).toBeVisible();
    await expect(preview).toContainText(catalog ? "Opening <notes> from the catalog." : "literal <markup>");
    await expect(page.locator("#conversation-empty")).toHaveText(
      (catalog ? "Catalog preview" : "Latest saved reply") + " · Opening conversation…",
    );
    await expect(preview).toHaveText(/…$/);
    await expect(preview.locator("*")).toHaveCount(0);
    assert.equal(await catalogRow.evaluate(row => row.isConnected && row.ariaCurrent), "true");
    await input.fill("A draft while opening");
    await expect(page.locator("#send")).toBeDisabled();
    await expect.poll(() => Boolean(resume)).toBe(true);
    if (mode !== "open" && mode !== "catalog") {
      valid = false;
      const method = mode === "logout" ? "account/updated" : "thread/" + mode.replace("catalog-", "");
      peer.send(JSON.stringify({ method, params: mode === "logout" ? { reason: "logout" } : { threadId: id } }));
      await expect(preview).toBeHidden();
      await expect(preview).toHaveText("");
      return;
    }
    // The reply can arrive between frames while the loading view is already on screen.
    await page.evaluate(() => {
      const previous = window.requestAnimationFrame;
      const pending = [];
      window.requestAnimationFrame = callback => { pending.push(callback); return 0x40000000 + pending.length; };
      window.releaseOpeningFrames = () => {
        window.requestAnimationFrame = previous;
        for (const callback of pending) previous.call(window, callback);
      };
    });
    await page.locator("#messages").evaluate(messages => {
      const observer = new MutationObserver(() => {
        if (!messages.querySelector(".message.agent")) return;
        observer.disconnect();
        const h = document.getElementById("history");
        window.firstTranscriptGap = h.scrollHeight - h.clientHeight - h.scrollTop;
      });
      observer.observe(messages, { childList: true, subtree: true });
    });
    resume();
    await expect(page.locator("#messages")).toContainText(other);
    await expect(preview).toHaveText("");
    await expect(input).toHaveValue("A draft while opening");
    await expect(page.locator("#send")).toBeEnabled();
    const history = page.locator("#history");
    assert(Math.abs(await page.evaluate(() => window.firstTranscriptGap)) <= 1);
    await expect.poll(() => history.evaluate(el => el.scrollTop > 0 &&
      Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1)).toBe(true);
    await page.evaluate(() => window.releaseOpeningFrames());
    await expect(item).toContainText("Draft");
    const draftRow = await item.elementHandle();
    const answer = await page.locator("#messages .message.agent").first().elementHandle();
    await item.press("Enter");
    await expect(page.locator("#send")).toBeEnabled();
    await expect(input).toHaveValue("A draft while opening");
    assert(await answer.evaluate(node => node.isConnected));
    assert.equal(resumes, 1);
    await page.goBack();
    await expect(item).not.toHaveAttribute("aria-current", "true");
    assert(await draftRow.evaluate(row => row.isConnected));
  } finally {
    await page.close();
  }
}

async function linkedSidebar(browser) {
  const [parent, other, side] = [1, 2, 3].map(n => id.slice(0, -1) + n);
  const context = await browser.newContext({viewport:{width:1360,height:800}});
  try {
    // The tab is visible while its first animation frame is pending.
    await context.addInitScript(() => { window.requestAnimationFrame = () => 1; });
    await fixture([parent, other], backend().handle)(context);
    const page = await context.newPage();
    await page.goto(origin + "/?thread=" + parent + "#token=test");
    const header = page.locator("#recent-side-chats button").filter({hasText:"Existing side"});
    const catalog = page.locator(`.catalog-side-chat[data-side-id="${side}"]`);
    await expect(header).toBeEnabled({timeout:1500});
    await expect(catalog).toBeVisible({timeout:1500});
    await expect(catalog).toBeEnabled();
    await catalog.evaluate(button => button.click());
    await expect(page.locator("#messages")).toContainText("Saved side response");
    assert.equal(new URL(page.url()).searchParams.get("side"), side);
    await page.locator("#return-main").evaluate(button => button.click());
    await expect(page.locator("#messages")).toContainText("Parent reference only", { timeout: 1500 });
    await expect(catalog).not.toHaveAttribute("aria-current", "true");
  } finally {
    await context.close();
  }
}

async function scopedSideSelection(browser) {
  const [parent, other, side, separate] = [1, 2, 3, 4].map(n => id.slice(0, -1) + n);
  const page = await browser.newPage({viewport:{width:1360,height:800}});
  try {
    const api = backend();
    await fixture([parent, other], request => {
      if (request.method !== "web/sideConversation/recent") return api.handle(request);
      const chats = [[parent, side, "Existing side"], [other, separate, "Other side"]]
        .filter(([parentId]) => request.params.threadIds.includes(parentId))
        .map(([parentId, id, name]) => ({ parentId, id, name, preview: "", active: false,
          updatedAt: Math.floor(Date.now() / 1000), storage: "attached" }));
      request.peer.send(JSON.stringify({ id: request.id, result: { chats } }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const pick = page.locator(`.catalog-side-chat[data-side-id="${side}"]`);
    const otherPick = page.locator(`.catalog-side-chat[data-side-id="${separate}"]`);
    await expect(otherPick).toBeVisible();
    const changes = await otherPick.evaluateHandle(button => {
      const records = [];
      new MutationObserver(batch => records.push(...batch)).observe(button, {subtree:true,
        attributes:true, attributeFilter:["hidden", "aria-current", "disabled"]});
      return records;
    });
    await pick.press("Enter");
    await expect(page.locator("#messages")).toContainText("Saved side response");
    await expect(pick).toHaveAttribute("aria-current", "true");
    await page.locator(`.session-row[data-thread-id="${other}"]`).click();
    await expect(page.locator("#messages")).toContainText("Other parent answer");
    await expect(pick).not.toHaveAttribute("aria-current", "true");
    assert.equal(await changes.evaluate(rows => rows.length), 0);
    await changes.dispose();
  } finally { await page.close(); }
}

async function selectedReceipt(browser, mixed) {
  const page = await browser.newPage();
  const thread = { id, cwd: "/studio", source: "cli", status: { type: "idle" }, historyMode: "paginated" };
  const reads = [];
  try {
    await fixture([id], ({ peer, id: rpc, method, params }) => {
      const send = result => peer.send(JSON.stringify({ id: rpc, result }));
      if (method === "initialize")
        send({ buildCommit: "a".repeat(40), webServerBuildCommit: (mixed ? "b" : "a").repeat(40) });
      else if (method === "thread/list")
        send({ data: params.archived || params.sectionId || params.sourceKinds?.length ? [] : [thread], nextCursor: null });
      else if (method === "thread/resume")
        send({ thread, initialTurnsPage: { data: [], nextCursor: null } });
      else if (method === "thread/read" || method === "thread/readMetadata") {
        reads.push({ method, params });
        send({ thread: { ...thread, name: "Saved session name" }, readState: { revision: "seen", firstUnread: null } });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=fixture");
    await page.locator(`.session-row[data-thread-id="${id}"]`).press("Enter");
    await expect(page.locator("#conversation-title")).toContainText("Saved session name");
    assert.deepEqual(reads, [mixed
      ? { method: "thread/read", params: { threadId: id, includeTurns: false } }
      : { method: "thread/readMetadata", params: { threadId: id } }]);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const mixed of [false, true]) await selectedReceipt(browser, mixed);
    await linkedSidebar(browser);
    await scopedSideSelection(browser);
    for (const mode of ["open", "catalog", "catalog-reverted", "reverted", "archived", "logout"]) await verify(browser, mode);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
