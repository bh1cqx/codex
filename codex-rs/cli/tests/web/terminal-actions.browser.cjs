const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 650, height: touch ? 400 : 650 }, hasTouch: touch, isMobile: touch,
  });
  const hit = button => touch ? button.tap() : button.click();
  const id = "00000000-0000-4000-8000-000000000001", shells = [], writes = [], turns = [], errors = [];
  const panel = page.locator("#workspace-terminal"), actions = panel.getByRole("button", { name: "Terminal actions", exact: true });
  const sheet = page.getByRole("dialog", { name: "Terminal actions", exact: true }), tabs = page.locator("#terminal-tabs");
  const field = n => panel.locator("#terminal-pane-" + n + " .xterm-helper-textarea");
  try {
    page.on("pageerror", e => errors.push(e.message));
    await fixture([id], ({ method, id, params, peer }) => {
      const reply = value => peer.send(JSON.stringify({ id, result: value }));
      if (method === "initialize") reply({ userAgent: "codex/0.177.4" });
      else if (method === "web/terminal/open") {
        shells.push(peer); reply({ shell: "sh", cwd: "/workshop" });
        peer.send(JSON.stringify({ method: "web/terminal/output", params: { data: Buffer.from("Saved build output\r\n$ ").toString("base64") } }));
      } else if (method === "web/terminal/write") { writes.push(Buffer.from(params.data, "base64").toString()); reply({}); }
      else if (method === "web/terminal/resize") reply({});
      else { if (["turn/start","turn/steer","thread/queue/add"].includes(method)) turns.push(method); return false; }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await hit(page.locator("#toggle-workspace-terminal"));
    await expect(panel.locator(".xterm-rows")).toContainText("Saved build output");
    await expect(actions).toBeVisible();
    const original = await tabs.elementHandle();
    await actions.focus();
    await page.keyboard.down("Enter");
    await expect(sheet).toBeHidden();
    await page.keyboard.up("Enter");
    await expect(sheet.getByRole("combobox", { name: "Active terminal" })).toBeFocused();
    assert(await tabs.evaluate((el, before) => el === before, original));
    const folder = sheet.getByRole("button", { name: "Show terminal folders" });
    const split = sheet.getByRole("button", { name: "New split terminal" });
    assert(Math.abs((await folder.boundingBox()).width - (await split.boundingBox()).width) < 2);
    await hit(folder);
    const folders = page.getByRole("dialog", { name: "Terminal folders", exact: true });
    await expect(folders.locator('[data-folder-kind="starting"] bdi')).toHaveText("/workshop");
    await hit(folders.getByRole("button", { name: "Close", exact: true }));
    await expect(sheet.getByRole("button", { name: "Show terminal folders" })).toBeFocused();
    await hit(sheet.getByRole("button", { name: "New split terminal" }));
    await expect(sheet).toBeHidden();
    await expect(field(2)).toBeFocused();
    await expect(panel.locator("#terminal-pane-2 .xterm-rows")).toContainText("Saved build output");

    await hit(actions);
    await tabs.selectOption("1");
    await expect(sheet).toBeHidden(); await expect(field(1)).toBeFocused();
    await field(1).press("x");
    await hit(actions);
    await hit(sheet.getByRole("button", { name: "Find in terminal" }));
    const find = page.locator("#terminal-find-query");
    await expect(find).toBeFocused(); await find.fill("Saved build");
    await expect(page.locator("#terminal-find-count")).toHaveText("1 of 1");
    await hit(actions);
    const fresh = sheet.getByRole("button", { name: "New split terminal" });
    await fresh.dispatchEvent("pointerdown", { isPrimary: true, button: 0, pointerType: "mouse" });
    await hit(sheet.getByRole("button", { name: "Close terminal actions" }));
    await expect(actions).toBeFocused();
    await expect(find).toHaveValue("Saved build");
    await hit(actions);
    await fresh.dispatchEvent("click", { detail: 1 });
    await expect(tabs.locator("option")).toHaveCount(2);
    await fresh.dispatchEvent("pointerdown", { isPrimary: true, button: 0, pointerType: "mouse" });
    await tabs.selectOption("2");
    await expect(field(2)).toBeFocused();
    await hit(actions);
    await fresh.dispatchEvent("click", { detail: 1 });
    await expect(tabs.locator("option")).toHaveCount(2);
    await fresh.press("Escape");
    await expect(sheet).toBeHidden(); await expect(actions).toBeFocused();

    await page.setViewportSize({ width: 1380, height: 800 });
    await expect(actions).toBeHidden();
    await expect(tabs).toBeFocused();
    await page.setViewportSize({ width: touch ? 320 : 390, height: touch ? 400 : 650 });
    shells[0].send(JSON.stringify({ method: "web/terminal/output", params: { data: Buffer.from("Signal\x07\r\n").toString("base64") } }));
    shells[1].send(JSON.stringify({ method: "web/terminal/exit", params: { exitCode: 0 } }));
    await expect(page.locator("#terminal-bell-status")).toHaveText("1 terminal has an unread bell");
    await expect(panel.locator("#terminal-relaunch")).toBeVisible();
    for (const button of [actions, panel.locator("#terminal-next-bell"), panel.locator("#terminal-hide")]) {
      assert(await button.evaluate(el => {
        const r = el.getBoundingClientRect();
        return r.left >= 0 && r.right <= innerWidth + 1 && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }));
    }
    await expect(actions).toBeVisible(); await hit(actions);
    shells[0].send(JSON.stringify({ method: "web/terminal/accountChanged", params: {} }));
    await expect(sheet).toBeHidden(); await expect(panel).toBeHidden();
    await expect(tabs.locator("option")).toHaveCount(0);
    assert.deepEqual(writes, ["x"]); assert.deepEqual(turns, []); assert.deepEqual(errors, []);
  } finally { await page.close(); }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false, true]) await check(browser, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
