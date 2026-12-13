const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2, 3].map(n => "00000000-0000-4000-8000-00000000000" + n);
async function verify(browser, touch) {
  const page = await browser.newPage({ viewport: { width: touch ? 320 : 1280, height: 780 }, hasTouch: touch, isMobile: touch });
  const hit = el => touch ? el.tap() : el.click();
  const entry = i => page.locator("#session-entry-" + ids[i]);
  const row = i => entry(i).locator(".session-row"), shortcut = i => entry(i).locator(".row-terminal");
  const panel = page.locator("#workspace-terminal"), tabs = panel.locator("#terminal-tabs");
  const field = n => panel.locator("#terminal-pane-" + n + " .xterm-helper-textarea");
  const names = ["Shared notes", "Shared notes", "Other"], shells = [], resumes = [], turns = [];
  let mainPeer, finishFirst;
  async function fresh(i) {
    await hit(entry(i).locator(".row-more"));
    await hit(page.getByRole("menuitem", { name: "New terminal here", exact: true }));
  }
  async function activate(button) {
    if (touch) await hit(button);
    else {
      await button.focus(); await page.keyboard.down("Enter"); await page.keyboard.down("Enter");
      await expect(panel).toBeHidden();
      await page.keyboard.up("Enter");
    }
  }
  try {
    await fixture(ids, ({ peer, id, method, params }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") { mainPeer = peer; reply({ userAgent: "codex/0.177.4" }); }
      else if (method === "thread/list") {
        let data = ids.map((id, i) => ({ id, name: names[i], cwd: "/checkout", source: "cli", ephemeral: false,
          status: { type: "idle" }, historyMode: "paginated", canAcceptDirectInput: true, updatedAt: 3-i }));
        if (params.archived || params.sectionId || params.attachedToThreadId ||
            (params.sourceKinds?.length && !params.sourceKinds.includes("cli"))) data = [];
        if (params.includedThreadIds) data = data.filter(t => params.includedThreadIds.includes(t.id));
        reply({ data, nextCursor: null });
      } else if (method === "web/terminal/open") {
        const shell = { peer, owner: params.threadId, writes: [] }; shells.push(shell);
        const deliver = () => {
          reply({ shell: "sh", cwd: "/checkout" });
          peer.send(JSON.stringify({ method: "web/terminal/output", params: { data: Buffer.from("Earlier output\r\n").toString("base64") } }));
        };
        if (shells.length === 1) finishFirst = deliver; else deliver();
      } else if (method === "web/terminal/write") {
        shells.find(s => s.peer === peer).writes.push(Buffer.from(params.data, "base64").toString()); reply({});
      } else if (method === "web/terminal/resize") reply({});
      else {
        if (method === "thread/resume") resumes.push(params.threadId);
        if (["turn/start","turn/steer","thread/queue/add"].includes(method)) turns.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await expect(row(0)).toContainText("Shared notes"); await expect(shortcut(0)).toHaveCount(0);
    await fresh(0); await expect.poll(() => typeof finishFirst).toBe("function");
    await hit(panel.locator("#terminal-hide"));
    await expect(shortcut(0)).toHaveAccessibleName("Show terminal for Shared notes");
    await expect(shortcut(1)).toHaveCount(0);
    const size = await shortcut(0).boundingBox();
    assert(size.width >= (touch ? 44 : 32) && size.height >= (touch ? 44 : 32));
    await activate(shortcut(0)); await expect(field(1)).toBeFocused(); await field(1).press("a");
    assert.equal(shells.length, 1); assert.deepEqual(shells[0].writes, []);
    finishFirst(); await expect.poll(() => shells[0].writes.join("")).toBe("a");
    await hit(panel.locator("#terminal-hide")); await expect(shortcut(0)).toBeFocused();
    names[0] = "Updated notes";
    mainPeer.send(JSON.stringify({method:"thread/name/updated",params:{threadId:ids[0],threadName:names[0]}}));
    await expect(shortcut(0)).toHaveAccessibleName("Show terminal for Updated notes");
    await expect(shortcut(0)).toBeFocused();
    await fresh(1); await expect(field(2)).toBeFocused(); await field(2).press("b");
    await hit(panel.locator("#terminal-hide"));
    await hit(page.locator("#select-sessions"));
    for (const i of [0,1]) { await hit(row(i)); await expect(row(i)).toHaveAttribute("aria-pressed","true"); }
    await activate(shortcut(0)); await expect(field(1)).toBeFocused();
    await hit(panel.locator("#terminal-hide")); await expect(shortcut(0)).toBeFocused();
    for (const i of [0,1]) await expect(row(i)).toHaveAttribute("aria-pressed","true");
    const oldButton = await shortcut(0).elementHandle();
    shells[0].peer.send(JSON.stringify({method:"web/terminal/exit",params:{exitCode:7}}));
    await expect(shortcut(0)).toHaveAccessibleName("Show closed terminal for Updated notes");
    await expect(shortcut(1)).toHaveAccessibleName("Show terminal for Shared notes");
    await activate(shortcut(0)); await expect(tabs).toHaveValue("1");
    await expect(panel.locator("#terminal-status")).toContainText("code 7");
    await expect(panel.locator("#terminal-pane-1 .xterm-rows")).toContainText("Earlier output");
    await hit(panel.locator("#terminal-kill")); await expect(tabs).toHaveValue("2");
    await hit(panel.locator("#terminal-hide")); await expect(shortcut(0)).toHaveCount(0); await expect(row(0)).toBeFocused();
    await oldButton.evaluate(el => el.click()); await expect(panel).toBeHidden();
    await expect(shortcut(2)).toHaveCount(0);
    assert.deepEqual(shells.map(s => s.owner), ids.slice(0,2));
    assert.deepEqual(shells.map(s => s.writes.join("")), ["a","b"]);
    assert.deepEqual(resumes, []); assert.deepEqual(turns, []);
    shells[1].peer.send(JSON.stringify({method:"web/terminal/accountChanged"}));
    await expect(shortcut(1)).toHaveCount(0);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false,true]) await verify(browser,touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
