const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2].map(n => "00000000-0000-4000-8000-00000000000" + n);
async function verify(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1280, height: touch ? 400 : 800 }, hasTouch: touch, isMobile: touch,
  });
  const threads = ids.map((id, i) => ({
    id, name: "Notes", cwd: "/shared", source: "cli", status: { type: "idle" },
    historyMode: "paginated", canAcceptDirectInput: true, ephemeral: false, updatedAt: 2-i,
  }));
  const panel = page.locator("#workspace-terminal"), tabs = panel.locator("#terminal-tabs");
  const open = panel.getByRole("button", { name: "Open session for this terminal" });
  const title = page.locator("#conversation-title"), draft = page.locator("#message");
  const pane = n => panel.locator("#terminal-pane-" + n);
  const field = n => pane(n).locator(".xterm-helper-textarea");
  const entry = id => page.locator("#session-entry-" + id);
  const hit = el => touch ? el.tap() : el.click();
  const shells = [], resumes = [], turns = [], lookups = [];
  let waitForOwner = false, release, missing = false, mainPeer, offline = false;
  const writes = () => shells.map(s => s.input.join(""));
  async function list() {
    if (await page.locator("#back").isVisible()) await hit(page.locator("#back"));
  }
  async function fresh(id, n) {
    await hit(entry(id).locator(".row-more"));
    await hit(page.getByRole("menuitem", { name: "New terminal here", exact: true }));
    await expect(field(n)).toBeFocused();
    await expect(panel.locator("#terminal-directory")).toHaveText("/shared");
  }
  try {
    await fixture(ids, ({ peer, id, method, params }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") {
        mainPeer = peer;
        if (!offline) reply({ userAgent: "codex/0.177.4" });
      }
      else if (method === "thread/list") {
        let data = params.archived || params.sectionId || params.attachedToThreadId ||
          (params.sourceKinds?.length && !params.sourceKinds.includes("cli")) ? [] : threads;
        if (params.includedThreadIds) {
          data = data.filter(t => params.includedThreadIds.includes(t.id) && !(missing && t.id === ids[0]));
          lookups.push(params);
          if (waitForOwner && params.includedThreadIds.length === 1 && params.includedThreadIds[0] === ids[0]) {
            waitForOwner = false;
            release = () => reply({ data, nextCursor: null });
            return true;
          }
        }
        reply({ data, nextCursor: null });
      } else if (method === "thread/read" || method === "thread/resume") {
        if (method === "thread/resume") resumes.push(params.threadId);
        reply({ thread: threads.find(t => t.id === params.threadId), initialTurnsPage: { data: [], nextCursor: null } });
      } else if (method === "web/terminal/open") {
        shells.push({ peer, owner: params.threadId, input: [] });
        reply({ shell: "sh", cwd: "/shared" });
        peer.send(JSON.stringify({ method: "web/terminal/output", params: {
          data: Buffer.from("Shell output " + shells.length + "\r\n").toString("base64"),
        }}));
      } else if (method === "web/terminal/write") {
        shells.find(s => s.peer === peer).input.push(Buffer.from(params.data, "base64").toString());
        reply({});
      } else if (method === "web/terminal/resize") reply({});
      else {
        if (["turn/start","turn/steer","thread/queue/add","thread/start"].includes(method)) turns.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await hit(entry(ids[0]).locator(".session-row")); await expect(page.locator("#attach-image")).toBeEnabled();
    await draft.fill("Owner draft"); await list();
    await fresh(ids[0], 1); await field(1).press("a"); await hit(panel.locator("#terminal-hide"));
    await fresh(ids[1], 2); await field(2).press("b");
    await hit(panel.locator("#terminal-split")); await expect(field(1)).toBeFocused();
    await hit(panel.locator("#terminal-hide")); await hit(entry(ids[1]).locator(".session-row"));
    await expect(page.locator("#attach-image")).toBeEnabled(); await draft.fill("Other draft");
    await draft.press("Control+Backquote"); await expect(field(1)).toBeFocused();
    if (!touch) await hit(panel.locator("#terminal-maximize"));
    await hit(panel.getByRole("button", { name: "Find in terminal" }));
    const query = panel.getByRole("searchbox"); await query.fill("Shell output 1");
    await expect(panel.locator("#terminal-find-count")).toHaveText("1 of 1");
    assert((await query.boundingBox()).width >= 40);
    if (touch) {
      await expect(panel.locator(".terminal-toolbar")).toBeHidden();
      await open.focus();
      await page.setViewportSize({ width: 720, height: 360 });
      await expect(panel.locator(".terminal-shell-controls #terminal-open-session")).toBeFocused();
      await page.setViewportSize({ width: 320, height: 400 });
      await expect(panel.locator("#terminal-find #terminal-open-session")).toBeFocused();
    }
    const before = resumes.length, oldLookups = lookups.length;
    waitForOwner = true;
    if (touch) await hit(open);
    else {
      await open.focus(); await page.keyboard.down("Enter"); await page.keyboard.down("Enter");
      assert.equal(resumes.length, before); assert.equal(lookups.length, oldLookups);
      await page.keyboard.up("Enter");
    }
    await expect.poll(() => typeof release).toBe("function"); await expect(open).toHaveAttribute("aria-busy","true");
    await hit(open); assert.equal(lookups.length, oldLookups + 1);
    const lookup = lookups.at(-1);
    assert.deepEqual(lookup.includedThreadIds, [ids[0]]); assert(lookup.currentAccountOnly && lookup.useStateDbOnly);
    assert.equal(lookup.archived, false); assert.equal(lookup.cwd, undefined);
    release(); release = null;
    await expect(draft).toHaveValue("Owner draft"); await expect(title).toBeFocused();
    await expect(panel).not.toHaveAttribute("data-maximized", "");
    await expect(query).toHaveValue("Shell output 1"); await expect(tabs).toHaveValue("1");
    await expect(pane(2)).toHaveAttribute("data-pane","first"); await expect(pane(1)).toHaveAttribute("data-pane","second");
    assert.equal(new URL(page.url()).searchParams.get("thread"), ids[0]);
    assert.deepEqual(resumes.slice(before), [ids[0]]); assert.deepEqual(writes(), ["a","b"]);
    await hit(open); await expect(title).toBeFocused(); assert.equal(resumes.length, before+1);
    await hit(page.locator("#terminal-add-draft")); await expect(draft).toHaveValue(/Owner draft[\s\S]*Shell output 1/);

    await hit(pane(2).locator(".terminal-pane-name")); await hit(open); await expect(draft).toHaveValue("Other draft");
    await tabs.selectOption("1"); waitForOwner = true; await hit(open);
    await expect.poll(() => typeof release).toBe("function");
    const prior = resumes.length;
    if (touch) {
      await hit(panel.locator("#terminal-hide")); await draft.press("Control+Backquote");
    } else { await tabs.selectOption("2"); await tabs.selectOption("1"); }
    release(); release = null;
    await expect(open).not.toHaveAttribute("aria-busy", "true");
    await expect(draft).toHaveValue("Other draft"); assert.equal(resumes.length, prior);

    waitForOwner = true; await hit(open);
    await expect.poll(() => typeof release).toBe("function");
    await field(1).press("x"); release(); release = null;
    await expect(open).not.toHaveAttribute("aria-busy", "true");
    await expect(field(1)).toBeFocused();
    await expect(draft).toHaveValue("Other draft"); assert.equal(resumes.length, prior);

    shells[0].peer.send(JSON.stringify({ method: "web/terminal/exit", params: { exitCode: 7 } }));
    missing = true; await hit(open);
    await expect(panel.locator("#terminal-status")).toContainText("no longer in the saved session list");
    await expect(panel.locator("#terminal-status")).toContainText("code 7");
    assert.equal(resumes.length, prior); await expect(draft).toHaveValue("Other draft");
    missing = false; await hit(open); await expect(title).toBeFocused();
    await expect(draft).toHaveValue(/Owner draft[\s\S]*Shell output 1/); await expect(pane(1).locator(".xterm-rows")).toContainText("Shell output 1");
    await hit(panel.locator("#terminal-new")); await expect(open).toBeHidden();
    await tabs.selectOption("1"); await hit(panel.locator("#terminal-maximize"));
    offline = true; mainPeer.close();
    await page.waitForFunction(() => document.getElementById("connection").dataset.state !== "connected");
    const offlineVisits = resumes.length;
    await hit(open); await expect(title).toBeFocused(); await expect(panel).not.toHaveAttribute("data-maximized", "");
    assert.equal(resumes.length, offlineVisits);
    assert.deepEqual(shells.map(s => s.owner), [ids[0], ids[1], undefined]);
    assert.deepEqual(writes(), ["ax","b",""]); assert.deepEqual(turns, []);
  } finally { await page.close(); }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false,true]) await verify(browser,touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
