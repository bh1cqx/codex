const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2, 3].map(n => "00000000-0000-4000-8000-00000000000" + n);

async function verify(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1280, height: 780 }, hasTouch: touch, isMobile: touch,
  });
  const panel = page.locator("#workspace-terminal"), tabs = panel.locator("#terminal-tabs");
  const pane = n => panel.locator("#terminal-pane-" + n);
  const field = n => pane(n).locator(".xterm-helper-textarea");
  const row = i => page.locator("#session-entry-" + ids[i]);
  const menu = page.locator("#row-menu"), header = page.locator("#thread-actions-menu");
  const show = m => m.getByRole("menuitem", { name: "Show session terminal", exact: true });
  const hit = el => touch ? el.tap() : el.click();
  const shells = [], turns = [];
  async function rowMenu(i) { await hit(row(i).locator(".row-more")); await expect(menu).toBeVisible(); }
  async function fresh(i) {
    await rowMenu(i);
    await hit(menu.getByRole("menuitem", { name: "New terminal here", exact: true }));
    await expect(panel.locator("#terminal-directory")).toHaveText("/shared");
  }
  async function useMenu(action) {
    if (touch) await hit(action);
    else { await action.focus(); await page.keyboard.press("Enter"); }
  }
  function exit(n) { shells[n-1].peer.send(JSON.stringify({ method: "web/terminal/exit", params: { exitCode: n } })); }
  try {
    await fixture(ids, ({peer, id, method, params}) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.177.4" });
      else if (method === "web/terminal/open") {
        shells.push({ peer, owner: params.threadId, input: [] });
        reply({ cwd: "/shared", shell: "sh" });
        peer.send(JSON.stringify({ method: "web/terminal/output", params: {
          data: Buffer.from("Retained output " + shells.length).toString("base64"),
        }}));
      } else if (method === "web/terminal/write") {
        shells.find(s => s.peer === peer).input.push(Buffer.from(params.data, "base64").toString());
        reply({});
      } else if (method === "web/terminal/resize") reply({});
      else {
        if (["turn/start", "turn/steer", "thread/queue/add"].includes(method)) turns.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await rowMenu(0); await expect(show(menu)).toBeHidden(); await page.keyboard.press("Escape");
    await fresh(0); await field(1).press("a"); await hit(panel.locator("#terminal-hide"));
    await fresh(1); await field(2).press("b"); await hit(panel.locator("#terminal-hide"));
    await fresh(0); await field(3).press("c");
    await hit(panel.locator("#terminal-split"));
    await expect(field(2)).toBeFocused();
    await tabs.selectOption("1"); await expect(field(1)).toBeFocused();
    await expect(pane(1)).toHaveAttribute("data-pane", "second");
    await expect(pane(3)).toHaveAttribute("data-pane", "first");
    await tabs.selectOption("2"); await expect(field(2)).toBeFocused();
    if (touch) await hit(panel.locator("#terminal-split"));
    await hit(panel.locator("#terminal-hide"));
    await rowMenu(0); await useMenu(show(menu));
    await expect(field(1)).toBeFocused();
    if (touch) {
      await expect(panel.locator("#terminal-split")).toHaveAttribute("aria-pressed", "false");
      await hit(panel.locator("#terminal-split"));
    }
    await expect(pane(1)).toHaveAttribute("data-pane", "first");
    await expect(pane(2)).toHaveAttribute("data-pane", "second");
    await expect(pane(3)).toBeHidden();
    await expect(pane(1).locator(".xterm-rows")).toContainText("Retained output 1");
    await page.keyboard.insertText("1");
    await expect.poll(() => shells.map(s => s.input.join(""))).toEqual(["a1", "b", "c"]);
    await field(1).press("Control+Backquote"); await expect(row(0).locator(".row-more")).toBeFocused();
    await rowMenu(2); await expect(show(menu)).toBeHidden(); await page.keyboard.press("Escape");

    // The two sessions share a directory. A conversation opens its own shell.
    await hit(row(1).locator(".session-row"));
    await expect(page.locator("#attach-image")).toBeEnabled();
    const draft = page.locator("#message");
    await draft.fill("Unsent draft");
    await hit(page.locator("#thread-actions")); await useMenu(show(header));
    await expect(field(2)).toBeFocused(); await expect(draft).toHaveValue("Unsent draft");
    await expect(pane(1)).toHaveAttribute("data-pane", "first");
    await expect(pane(2)).toHaveAttribute("data-pane", "second");
    await hit(panel.locator("#terminal-hide"));
    await expect(page.locator("#thread-actions")).toBeFocused();
    await draft.fill("/terminal session"); await hit(page.locator("#send"));
    await expect(field(2)).toBeFocused(); await expect(draft).toHaveValue("");
    assert.equal(shells.length, 3);

    // Prefer a running shell even when a closed one was selected more recently.
    await tabs.selectOption("1"); exit(1);
    await expect(tabs.locator("option:checked")).toContainText("(closed)");
    await hit(panel.locator("#terminal-hide"));
    if (await page.locator("#back").isVisible()) await hit(page.locator("#back"));
    await rowMenu(0); await useMenu(show(menu)); await expect(field(3)).toBeFocused();
    exit(3); await expect(panel.locator("#terminal-status")).toContainText("code 3");
    await tabs.selectOption("1"); await hit(panel.locator("#terminal-hide"));
    await rowMenu(0); await useMenu(show(menu));
    await expect(tabs).toHaveValue("1"); await expect(panel.locator("#terminal-status")).toContainText("code 1");
    await expect(pane(1).locator(".xterm-rows")).toContainText("Retained output 1");
    await hit(panel.locator("#terminal-kill")); await tabs.selectOption("3"); await hit(panel.locator("#terminal-kill"));
    await hit(panel.locator("#terminal-hide")); await rowMenu(0); await expect(show(menu)).toBeHidden();
    await page.keyboard.press("Escape"); await rowMenu(1); await expect(show(menu)).toBeVisible();
    assert.deepEqual(shells.map(s => s.owner), [ids[0], ids[1], ids[0]]);
    assert.deepEqual(shells.map(s => s.input.join("")), ["a1", "b", "c"]);
    assert.deepEqual(turns, []);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const touch of [false, true]) await verify(browser, touch);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
