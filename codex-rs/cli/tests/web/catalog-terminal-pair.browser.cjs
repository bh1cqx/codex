const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1200, height: 780 }, isMobile: touch, hasTouch: touch,
  });
  const hit = control => touch ? control.tap() : control.click();
  const ids = [1, 2].map(n => "00000000-0000-4000-8000-00000000000" + n);
  const threads = ids.map((id, index) => ({
    id, name: ["Build review", "Preview server"][index], cwd: "/project", source: "cli",
    ephemeral: false, historyMode: "paginated", status: { type: "idle" },
    updatedAt: 10 - index, canAcceptDirectInput: true,
  }));
  const panel = page.locator("#workspace-terminal"), tabs = page.locator("#terminal-tabs"), hide = panel.locator("#terminal-hide");
  const entry = i => page.locator("#session-entry-" + ids[i]);
  const item = name => page.getByRole("menuitem", {name, exact:true});
  const pane = n => panel.locator("#terminal-pane-" + n), sockets = [], effects = [], errors = [];
  const chooser = page.getByRole("dialog", {name:"Choose terminals for a split", exact:true});
  const first = chooser.getByRole("combobox",{name:"First pane",exact:true}), second = chooser.getByRole("combobox",{name:"Second pane",exact:true});
  const apply = chooser.getByRole("button",{name:"Show split",exact:true});
  function send(n,method,params) { sockets[n-1].send(JSON.stringify({method,params})); }
  function output(n,text) { send(n,"web/terminal/output",{data:Buffer.from(text).toString("base64")}); }
  async function fresh(i,n) {
    await hit(entry(i).locator(".row-more"));
    await hit(item("New terminal here"));
    await expect(tabs).toHaveValue(String(n));
    await expect(panel.locator("#terminal-directory")).toHaveText("/project");
    output(n,"\x1b]2;Build log\x07output-"+n+"\r\n");
    await expect(pane(n).locator(".xterm-rows")).toContainText("output-"+n);
    if (n === 1) {
      send(n, "web/terminal/exit", { exitCode: 0 });
      await expect(tabs.locator('option[value="1"]')).toContainText("closed");
    }
    await hit(hide);
  }
  async function pair(left,right,active) {
    await expect(pane(left)).toHaveAttribute("data-pane","first");
    await expect(pane(right)).toHaveAttribute("data-pane","second");
    await expect(tabs).toHaveValue(String(active));
  }
  try {
    page.on("pageerror",e=>errors.push(e.message));
    await fixture(ids, ({ peer, id, method, params }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.177.4" });
      else if (method === "thread/list") {
        let data = params.archived || params.sectionId || params.attachedToThreadId ||
          (params.sourceKinds?.length && !params.sourceKinds.includes("cli")) ? [] : threads;
        if (params.includedThreadIds) data = data.filter(t => params.includedThreadIds.includes(t.id));
        reply({ data, nextCursor: null });
      } else if (method === "web/terminal/open") {
        sockets.push(peer);
        reply({ cwd: "/project", shell: "sh" });
      } else if (method === "web/terminal/resize") reply({});
      else {
        if (["thread/resume", "turn/start", "turn/steer", "web/terminal/write"].includes(method)) effects.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin+"/#token=test");
    await expect(page.locator(".session-row")).toHaveCount(2);
    await fresh(0,1);
    await fresh(0,2);
    await fresh(1,3);
    await hit(entry(0).locator(".row-more"));
    const both=item("Show both terminals in a split");
    const stale=await both.elementHandle();
    await hit(both);
    await pair(1,2,2);
    await expect(chooser).toBeHidden();
    await expect(pane(1).locator(".xterm-rows")).toContainText("output-1");
    await expect(pane(2).locator(".xterm-rows")).toContainText("output-2");
    assert.equal(sockets.length,3);
    await hit(hide);
    await expect(entry(0).locator(".row-more")).toBeFocused();
    await fresh(0,4);
    await stale.dispatchEvent("click",{detail:1});
    await expect(panel).toBeHidden();
    await expect(chooser).toBeHidden();

    await hit(entry(0).locator(".row-more"));
    await hit(item("Browse session terminals"));
    const choose=entry(0).getByRole("button",{name:"Choose terminals for a split · Build review",exact:true});
    await expect(choose).toBeVisible();
    await hit(choose);
    await expect(first).toBeFocused();
    await expect(chooser.locator("#terminal-pair-owner")).toHaveText("Build review");
    await expect(first.locator('option[value="1"]')).toHaveText("Terminal 1 (closed) · Build log");
    await expect(first.locator('option[value="3"]')).toHaveCount(0);
    const swapChoices=chooser.getByRole("button",{name:"Swap choices"});
    await expect(first).toHaveValue("1");
    await expect(second).toHaveValue("4");
    await hit(swapChoices);
    await expect(first).toHaveValue("4");
    await expect(second).toHaveValue("1");
    await expect(first.locator('option[value="1"]')).toBeDisabled();
    await expect(second.locator('option[value="4"]')).toBeDisabled();
    output(4,"\x1b]2;New title\x07");
    await expect(first.locator('option[value="4"]')).toHaveText("Terminal 4 · New title");
    await apply.dispatchEvent("pointerdown",{isPrimary:true,button:0,pointerType:"mouse"});
    await first.selectOption("2");
    await apply.dispatchEvent("click",{detail:1});
    await expect(chooser).toBeVisible();
    await hit(apply);
    await pair(2,1,2);
    await expect(chooser).toBeHidden();
    assert.equal(sockets.length,4);
    await hit(panel.getByRole("button",{name:"Find in terminal"}));
    const query=panel.locator("#terminal-find-query");
    await query.fill("output-2");
    await expect(panel.locator("#terminal-find-count")).toHaveText("1 of 1");
    await hit(choose);
    await second.selectOption("4");
    await hit(apply);
    await pair(2,4,2);
    await expect(query).toBeFocused();
    await expect(query).toHaveValue("output-2");
    await expect(panel.locator("#terminal-find-count")).toHaveText("1 of 1");
    await hit(choose);
    await hit(chooser.getByRole("button",{name:"Cancel"}));
    await expect(choose).toBeFocused();
    await hit(choose);
    await apply.focus();
    await apply.dispatchEvent("pointerdown", { isPrimary:true, button:0, pointerType:"mouse" });
    await panel.locator("#terminal-kill").evaluate(button => button.click());
    await expect(first).toHaveValue("");
    await expect(second).toHaveValue("4");
    await expect(chooser.getByRole("status")).toHaveText("Choose another terminal for the first pane.");
    await expect(apply).toBeDisabled();
    await expect(swapChoices).toBeDisabled();
    await first.selectOption("1");
    await expect(chooser.getByRole("status")).toHaveCount(0);
    await apply.dispatchEvent("click", { detail:1 });
    await expect(chooser).toBeVisible();
    send(3,"web/terminal/accountChanged",{});
    await expect(chooser).toBeHidden();
    await expect(panel).toBeHidden();
    await expect(page.locator("#terminal-pair-dialog option")).toHaveCount(0);
    await expect(page.locator("#terminal-pair-owner")).toBeEmpty();
    assert.deepEqual(effects,[]);assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false, true]) await check(browser, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
