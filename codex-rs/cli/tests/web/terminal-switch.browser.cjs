const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1200, height: 780 }, isMobile: touch, hasTouch: touch,
  });
  const thread = "00000000-0000-4000-8000-000000000001", shells = [], writes = [], turns = [], errors = [];
  const hit = button => touch ? button.tap() : button.click();
  const panel = page.locator("#workspace-terminal"), tabs = page.locator("#terminal-tabs"), composer = page.locator("#message");
  const search = panel.getByRole("button", { name: "Search terminals", exact: true });
  const picker = page.getByRole("dialog", { name: "Switch terminal", exact: true });
  const query = picker.getByRole("combobox", { name: "Search terminals", exact: true });
  const results = picker.getByRole("option"), pane = n => panel.locator("#terminal-pane-" + n);
  function output(n, text) {
    shells[n - 1].send(JSON.stringify({ method: "web/terminal/output", params: { data: Buffer.from(text).toString("base64") } }));
  }
  async function command(text) {
    await composer.fill(text);
    if (touch) await hit(page.locator("#send")); else await composer.press("Enter");
  }
  async function rename(name) {
    await tabs.focus(); await tabs.press("F2");
    const dialog = page.getByRole("dialog", { name: "Rename terminal", exact: true });
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(name);
    await hit(dialog.getByRole("button", { name: "Save", exact: true }));
  }
  try {
    page.on("pageerror", e => errors.push(e.message));
    await fixture([thread], ({ peer, id, method, params }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.177.4" });
      else if (method === "web/terminal/open") {
        shells.push(peer);
        reply({ cwd: params.threadId ? "/project" : "/console", shell: "sh" });
      } else if (method === "web/terminal/write") {
        writes.push(Buffer.from(params.data, "base64").toString()); reply({});
      } else if (method === "web/terminal/resize") reply({});
      else {
        if (["turn/start", "turn/steer", "thread/queue/add"].includes(method)) turns.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await hit(page.locator(".session-row").first()); await expect(page.locator("#attach-image")).toBeEnabled();
    await command("/terminal switch");
    await expect(page.locator("#notice")).toContainText("Open a terminal to use the terminal switcher");
    await expect(composer).toHaveValue("/terminal switch");
    assert.equal(shells.length, 0);
    await hit(page.locator("#notice button"));
    await command("/terminal new");
    await expect(panel.locator("#terminal-directory")).toHaveText("/console"); await expect(search).toBeHidden();
    output(1,"\x1b]2;Shared tool\x07first log\r\n");
    await rename("Frontend verification report");
    await hit(panel.getByRole("button", { name: "New terminal", exact: true }));
    await expect.poll(() => shells.length).toBe(2);
    output(2,"\x1b]2;Shared tool\x07retained artifact\r\n");
    shells[1].send(JSON.stringify({ method: "web/terminal/exit", params: { exitCode: 0 } }));
    await expect(tabs.locator('option[value="2"]')).toContainText("closed");
    await rename("Frontend résumé");
    await hit(panel.locator("#terminal-hide")); await command("/terminal here");
    await expect(panel.locator("#terminal-directory")).toHaveText("/project");
    output(3,"\x1b]2;Project shell\x07third log\r\n");
    await hit(panel.getByRole("button", { name:"Maximize terminal panel" })); await hit(panel.locator("#terminal-split"));
    await tabs.selectOption("3"); await pane(3).locator(".xterm-helper-textarea").press("x");
    await expect.poll(() => writes.join("")).toBe("x");
    await hit(search); await expect(query).toBeFocused(); await expect(results).toHaveCount(3);
    await expect(query).toHaveAttribute("aria-activedescendant", "terminal-switch-option-3");
    await query.fill("shared TOOL"); await expect(results).toHaveCount(2);
    await expect(results.first()).toContainText("Standalone"); await expect(results.first()).toContainText("Program Shared tool");
    await query.press("ArrowDown"); await expect(query).toHaveAttribute("aria-activedescendant", "terminal-switch-option-2");
    await query.fill("re\u0301sume\u0301"); await expect(results).toHaveCount(1); await expect(results).toContainText("Frontend résumé");
    const old = await results.elementHandle();
    await query.fill("#20"); await expect(results).toHaveCount(0); await expect(picker.getByRole("status")).toHaveText("No matching terminals");
    await query.press("Enter"); await old.dispatchEvent("click", { detail: 1 }); await expect(query).toBeFocused();
    await query.fill("#002"); await expect(results).toHaveCount(1); await expect(results).toContainText("Closed");
    await page.keyboard.down("Enter"); await query.fill("#1"); await page.keyboard.up("Enter");
    await expect(picker).toBeVisible(); await expect(tabs).toHaveValue("3");
    await query.fill("#2"); await query.dispatchEvent("compositionstart"); await query.press("Enter"); await expect(picker).toBeVisible();
    await query.dispatchEvent("compositionend", { data: "#2" });
    if (touch) await hit(results); else {
      await page.keyboard.down("Enter"); await page.keyboard.down("Enter");
      await expect(picker).toBeVisible(); await page.keyboard.up("Enter");
    }
    await expect(picker).toBeHidden(); await expect(tabs).toHaveValue("2");
    await expect(pane(2)).toHaveAttribute("data-pane","first"); await expect(pane(1)).toHaveAttribute("data-pane","second");
    await expect(pane(2).locator(".xterm-rows")).toContainText("retained artifact");
    assert.equal(shells.length,3); assert.deepEqual(writes,["x"]);
    await hit(panel.locator("#terminal-hide"));
    await command("/terminal switch ShArEd Tool");
    await expect(query).toBeFocused(); await expect(query).toHaveValue("ShArEd Tool"); await expect(results).toHaveCount(2);
    await expect(panel).toBeHidden();
    await page.keyboard.down("Escape"); await page.keyboard.down("Escape");
    await expect(picker).toBeVisible(); await expect(query).toHaveValue("ShArEd Tool");
    await page.keyboard.up("Escape");
    await expect(composer).toBeFocused(); await expect(panel).toBeHidden();
    await expect(page.locator("#terminal-switch-query")).toHaveValue(""); await expect(page.locator("#terminal-switch-results")).toBeEmpty();
    await command("/terminal switch"); await expect(query).toBeFocused();
    shells[0].send(JSON.stringify({ method: "web/terminal/accountChanged", params: {} }));
    await expect(picker).toBeHidden(); await expect(page.locator("#terminal-switch-results")).toBeEmpty();
    assert.deepEqual(turns,[]); assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false,true]) await check(browser,touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode=1; });
