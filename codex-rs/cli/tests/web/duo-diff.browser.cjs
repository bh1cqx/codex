const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { mockPreferences } = require("./preferences.browser.cjs");

const ids = [1, 2].map((i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
const sessionPath = "ledger.txt";
function patch(file, value) {
  return `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-before\n+${value}\n`;
}

async function verify(browser, width) {
  const page = await browser.newPage({
    viewport: { width, height: 680 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
  });
  try {
    const resumes = [], preferences = mockPreferences();
    preferences.replaceOnDisk({ ...preferences.current, mobileViewerFontSize: 18, desktopViewerFontSize: 12 });
    let peer, release;
    await fixture(ids, (request) => {
      const { id, method, params } = request;
      peer = request.peer;
      if (preferences.handle(request)) return true;
      const respond = (result) => request.peer.send(JSON.stringify({ id, result }));
      const first = params?.threadId === ids[0];
      const file = first ? sessionPath : "other.txt";
      const root = first ? "/example/ledger" : "/example/other";
      if (method === "thread/resume" || method === "thread/read") {
        if (method === "thread/resume") resumes.push(params.threadId);
        respond({
          thread: { id: params.threadId, name: file, cwd: root, historyMode: "paginated", canAcceptDirectInput: true, status: { type: "idle" } },
          initialTurnsPage: { data: [{
            id: "review", status: "completed",
            items: [{ id: "answer", type: "agentMessage", text: "Check the revised ledger." }],
            diff: patch(file, first ? "Recorded first session" : "Recorded second session") + patch("notes.txt", "Supporting notes"),
          }], nextCursor: null },
        });
      } else if (method === "web/worktree/list") {
        respond({ worktrees: [{ path: root, branch: "feature" }] });
      } else if (method === "web/worktree/diff") {
        const result = {
          root, mode: params.mode, branch: "feature", baseLabel: "HEAD", baseOid: "a".repeat(40), headOid: "b".repeat(40),
          diff: patch(sessionPath, params.mode === "staged" ? "Staged result" : "Working tree result") + patch("notes.txt", "Other working file"), warnings: [],
        };
        if (release === null) release = () => respond({ ...result, diff: patch("late.txt", "Late from the first session") });
        else respond(result);
      } else return false;
      return true;
    })(page);
    await page.addInitScript(() => localStorage.setItem("codex-duo-layout", "1"));
    await page.goto(`${origin}/?thread=${ids[0]}#token=test`);
    const mode = (name) => page.locator(`#duo-layout [data-mode="${name}"]`);
    const field = page.locator("#message"), panel = page.locator("#diff-panel"), changes = page.locator("#diff-changes");
    const inline = page.locator("#duo-diff > #diff-panel[data-duo-inline]");
    const marked = changes.locator("[data-line-selected]");
    const menu = async (name) => {
      const button = page.locator(`#diff-${name}-toggle`);
      if (await button.getAttribute("aria-expanded") !== "true") await button.tap();
    };
    const pickFile = async () => {
      await menu("files");
      await page.locator('#diff-files button[data-path="ledger.txt"]').tap();
      const button = page.locator("#diff-files-toggle");
      if (await button.getAttribute("aria-expanded") === "true") await button.tap();
    };
    await page.locator('[data-item-id="answer"]').waitFor();
    await field.fill("Keep the existing draft.");
    await mode("chat-diff").tap();
    await inline.waitFor();
    await changes.getByText("Recorded first session", { exact: false }).first().waitFor();
    assert.equal(await panel.evaluate((node) => node.matches(":modal")), false);
    assert.equal(await panel.evaluate((node) => node.style.getPropertyValue("--viewer-font-size")), "18px");
    await pickFile();
    await changes.locator("[data-new-line]").filter({ hasText: "Recorded first session" }).first().tap();
    await mode("chat-only").tap();
    await panel.waitFor({ state: "hidden" });
    await mode("chat-diff").tap();
    await marked.waitFor();
    assert.equal(await changes.locator(".diff-file:not([hidden])").count(), 1);
    const heldLine = await marked.elementHandle();
    await field.tap();
    await field.press("End");
    await page.keyboard.type(" With a note");
    await page.setViewportSize({ width, height: 310 });
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await page.locator("#workspace").getAttribute("data-duo-mode"), "chat-diff");
    assert(await inline.isVisible());
    assert(await heldLine.evaluate((node) => node.isConnected && node.hasAttribute("data-line-selected")));
    assert(await field.evaluate((el) => el === document.activeElement));
    await page.keyboard.type(" while reviewing.");
    await page.setViewportSize({ width, height: 680 });
    await inline.waitFor();
    assert((await field.inputValue()).includes("With a note while reviewing."));
    await page.getByRole("button", { name: "Full screen diff" }).tap();
    await page.waitForFunction(() => document.getElementById("diff-panel").matches(":modal"));
    await marked.waitFor();
    await page.keyboard.press("Escape");
    await inline.waitFor();
    await marked.waitFor();
    await page.locator("#diff-ask").tap();
    await page.waitForFunction(() => document.getElementById("message").value.includes("Recorded first session"));
    assert((await field.inputValue()).startsWith("Keep the existing draft."));
    assert.equal(new URL(page.url()).searchParams.has("diff"), false);
    const watchFiles = () => page.locator("#diff-files").evaluateHandle(list => {
      let count = 0;
      const observer = new MutationObserver(records => { count += records.length; });
      observer.observe(list, { attributes: true, childList: true, subtree: true });
      return () => {
        count += observer.takeRecords().length;
        observer.disconnect();
        return count;
      };
    });
    const notify = (method, params) => peer.send(JSON.stringify({ method, params: { threadId: ids[0], ...params } }));
    const fullDiffUpdates = await watchFiles();
    notify("item/completed", {
      turnId: "review", item: { id: "stream", type: "agentMessage", text: "New reply while reviewing." },
    });
    await page.locator('[data-item-id="stream"]').waitFor();
    assert.equal(await fullDiffUpdates.evaluate(stop => stop()), 0);
    await page.getByRole("link", { name: "2 files changed", exact: true }).tap();
    await page.waitForFunction(() => document.getElementById("diff-this-turn").textContent === "Turn 1 changes");
    notify("turn/started", { turn: { id: "next", status: "inProgress", items: [
      { id: "reply", type: "agentMessage", text: "Next reply" },
    ] } });
    const reply = page.locator('[data-item-id="reply"] .rich');
    await reply.waitFor();
    const turnDiffUpdates = await watchFiles();
    const append = delta => notify("item/agentMessage/delta", { turnId: "next", itemId: "reply", delta });
    append(" in");
    append(" progress.");
    await reply.getByText("Next reply in progress.", { exact: true }).waitFor();
    assert.equal(await turnDiffUpdates.evaluate(stop => stop()), 0);
    notify("turn/diff/updated", { turnId: "review", diff: patch(sessionPath, "Revised patch") });
    append(" Still working.");
    await changes.getByText("+Revised patch", { exact: true }).waitFor();
    await reply.getByText(/Still working\./).waitFor();
    await menu("options");
    await page.locator("#diff-source").selectOption("/example/ledger");
    await menu("options");
    await page.locator("#diff-compare").selectOption("working");
    await changes.getByText("Working tree result", { exact: false }).first().waitFor();
    await pickFile();
    await menu("options");
    await page.locator("#diff-compare").selectOption("staged");
    await changes.getByText("Staged result", { exact: false }).first().waitFor();
    assert.equal(await changes.locator(".diff-file:not([hidden])").count(), 1);
    await mode("chat-only").tap();
    await panel.waitFor({ state: "hidden" });
    await mode("chat-diff").tap();
    await inline.waitFor();
    assert.equal(await page.locator("#diff-source").inputValue(), "/example/ledger");
    assert.equal(await page.locator("#diff-compare").inputValue(), "staged");
    assert.equal(await changes.locator(".diff-file:not([hidden])").count(), 1);
    await menu("options");
    release = null;
    await page.locator("#diff-git-refresh").tap();
    for (let i = 0; !release && i < 100; i++) await page.waitForTimeout(15);
    assert(release);
    await mode("sessions-chat").tap();
    await page.locator(`#session-entry-${ids[1]} .session-row`).tap();
    await page.waitForFunction((id) => new URL(location.href).searchParams.get("thread") === id, ids[1]);
    await mode("chat-diff").tap();
    await changes.getByText("Recorded second session", { exact: false }).first().waitFor();
    release();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert(!(await changes.textContent()).includes("Late from the first session"));
    assert.equal(await page.locator("#diff-source").inputValue(), "");
    assert.equal(await marked.count(), 0);
    assert.equal(await field.inputValue(), "");
    assert.deepEqual(resumes, ids);
  } finally {
    await page.close();
  }
}

(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch();
  try {
    for (const width of [744, 900]) await verify(browser, width);
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error.stack); process.exitCode = 1; });
