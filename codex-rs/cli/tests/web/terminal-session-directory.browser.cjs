const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { backend } = require("./side-conversations.browser.cjs");

const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
const folders = ["/project/Writer files", "/project/Review 文件"];
const side = "00000000-0000-4000-8000-000000000003";
async function verify(browser, touch, popout, legacy = false, sideWindow = false) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1280, height: 780 }, hasTouch: touch, isMobile: touch,
  });
  const threads = ids.map((id, index) => ({
    id, cwd: folders[index], name: ["Writer", "Reviewer"][index], status: { type: "idle" },
    historyMode: "paginated", canAcceptDirectInput: true, ephemeral: false, updatedAt: 2 - index,
  }));
  const shells = [], turns = [], resumed = [];
  const sides = backend();
  let unavailable = false;
  const hit = node => touch ? node.tap() : node.click();
  const field = n => page.locator("#terminal-pane-" + n + " .xterm-helper-textarea");
  const panel = page.locator("#workspace-terminal"), directory = panel.locator("#terminal-directory");
  const tabs = panel.locator("#terminal-tabs"), draft = page.locator("#message");
  const row = i => page.locator("#session-entry-" + ids[i]);
  const action = page.getByRole("menuitem", { name: "New terminal here", exact: true });
  async function ready(n, cwd) {
    await expect(tabs).toHaveValue(String(n));
    await expect(directory).toHaveText(cwd);
    await expect(field(n)).toBeFocused();
  }
  try {
    await fixture(ids, ({peer, id, method, params}) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: legacy ? "codex/0.169.0" : "codex/0.177.4" });
      else if (method === "thread/list") {
        let data = params.archived || params.sectionId || params.attachedToThreadId ||
          (params.sourceKinds?.length && !params.sourceKinds.includes("cli")) ? [] : threads;
        if (params.includedThreadIds) data = data.filter(t => params.includedThreadIds.includes(t.id));
        reply({ data, nextCursor: null });
      } else if (method === "thread/read" || method === "thread/resume") {
        if (method === "thread/resume") resumed.push(params.threadId);
        const thread = params.threadId === side
          ? { ...threads[0], id: side, name: "Notes", attachedToThreadId: ids[0], forkedFromId: ids[0], threadSource: "tui_side_chat" }
          : threads.find(t => t.id === params.threadId);
        reply({ thread, initialTurnsPage: {data: [], nextCursor: null} });
      } else if (method === "web/terminal/open") {
        const thread = threads.find(t => t.id === params.threadId);
        assert.deepEqual(Object.keys(params).sort(), thread ? ["cols","rows","threadId"] : ["cols","rows"]);
        shells.push({ peer, owner: params.threadId, input: [] });
        if (unavailable && thread) peer.send(JSON.stringify({ id, error: {code:-32000,message:"The session working directory is unavailable."} }));
        else reply({ shell: "sh", cwd: thread?.cwd || "/console" });
      } else if (method === "web/terminal/write") {
        shells.find(s => s.peer === peer).input.push(Buffer.from(params.data, "base64").toString());
        reply({});
      } else if (method === "web/terminal/resize") reply({});
      else if (method.startsWith("web/sideConversation/")) return sides.handle({peer,id,method,params});
      else {
        if (["turn/start","turn/steer","thread/queue/add"].includes(method)) turns.push(method);
        return false;
      }
      return true;
    })(page);
    const route = popout ? "/?view=session&thread=" + (sideWindow ? ids[0] + "&side=" + side : ids[1]) : "/";
    await page.goto(origin + route + "#token=test");
    if (legacy) {
      await hit(row(1).locator(".row-more")); await expect(action).toBeHidden();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Control+Backquote"); await ready(1, "/console");
      assert.equal(shells[0].owner, undefined);
      return;
    }
    if (popout) {
      await expect(page.locator("#attach-image")).toBeEnabled();
      const owner = sideWindow ? 0 : 1;
      if (sideWindow) await expect.poll(() => resumed.includes(side)).toBe(true);
      await draft.fill("/terminal here");
      await hit(page.locator("#send")); await ready(1, folders[owner]);
      await expect(draft).toHaveValue("");
      await hit(panel.locator("#terminal-split")); await ready(2, folders[owner]);
      assert.deepEqual(shells.map(s => s.owner), [ids[owner], ids[owner]]);
      await hit(panel.locator("#terminal-new")); await ready(3, "/console");
      await hit(panel.locator("#terminal-hide"));
      await hit(page.locator("#thread-actions"));
      await hit(page.getByRole("menuitem", { name: "Show session terminal" })); await ready(2, folders[owner]);
      assert.deepEqual(shells.map(s => s.owner), [ids[owner], ids[owner], undefined]);
      const visits = resumed.length;
      await hit(panel.getByRole("button", { name: "Open session for this terminal" }));
      await expect(page.locator("#conversation-title")).toBeFocused();
      await expect.poll(() => new URL(page.url()).searchParams.get("side")).toBeNull();
      assert.equal(new URL(page.url()).searchParams.get("thread"), ids[owner]);
      assert.deepEqual(resumed.slice(visits), sideWindow ? [ids[owner]] : []);
      await expect(tabs).toHaveValue("2");
    } else {
      await row(0).locator(".session-row").focus();
      await page.keyboard.press("Control+Backquote"); await ready(1, "/console");
      await page.keyboard.insertText("unfinished");
      await expect.poll(() => shells[0].input.join("")).toBe("unfinished");
      await field(1).press("Control+Backquote");
      const attachmentsBefore = resumed.length;
      await hit(row(1).locator(".row-more"));
      if (touch) await hit(action); else await action.press("Enter");
      await ready(2, folders[1]);
      await expect(tabs.locator("option:checked")).toContainText("Review 文件");
      assert.equal(resumed.length, attachmentsBefore);
      await field(2).press("Control+Backquote");
      await expect(row(1).locator(".row-more")).toBeFocused();
      await hit(row(0).locator(".session-row")); await expect(page.locator("#attach-image")).toBeEnabled();
      await draft.fill("Keep this draft");
      await hit(page.locator("#thread-actions")); await hit(action); await ready(3, folders[0]);
      await expect(draft).toHaveValue("Keep this draft");
      await hit(panel.locator("#terminal-new")); await ready(4, "/console");
      assert.deepEqual(shells.map(s => s.owner), [undefined, ids[1], ids[0], undefined]);
      unavailable = true;
      await hit(page.locator("#thread-actions")); await hit(action);
      await expect(panel.locator("#terminal-status")).toContainText("unavailable");
      await expect(tabs.locator("option:checked")).toContainText("(closed)");
      await tabs.selectOption("1"); await ready(1, "/console");
      assert.equal(shells[0].input.join(""), "unfinished");
      await expect(draft).toHaveValue("Keep this draft");
    }
    assert.deepEqual(turns, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const touch of [false,true]) {
      await verify(browser, touch, false);
      await verify(browser, touch, true);
    }
    await verify(browser, false, false, true);
    await verify(browser, true, true, false, true);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
