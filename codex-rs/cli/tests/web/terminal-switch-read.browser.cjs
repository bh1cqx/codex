const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1200, height: touch ? 420 : 800 }, isMobile: touch, hasTouch: touch,
  });
  const hit = button => touch ? button.tap() : button.click();
  const id = "00000000-0000-4000-8000-000000000001", sockets = [], writes = [], turns = [], errors = [];
  const panel = page.locator("#workspace-terminal"), tabs = panel.locator("#terminal-tabs"), composer = page.locator("#message");
  const picker = page.locator("#terminal-switch-dialog"), search = picker.getByRole("combobox");
  const peek = picker.getByRole("button", { name: "Read output", exact: true });
  const reader = page.getByRole("dialog", { name: "Terminal output", exact: true });
  const text = reader.getByRole("textbox"), pane = n => panel.locator("#terminal-pane-" + n);
  async function command(value) {
    await composer.fill(value);
    if (touch) await hit(page.locator("#send")); else await composer.press("Enter");
  }
  function send(n, method, params) { sockets[n - 1].send(JSON.stringify({ method, params })); }
  function output(n, string) { send(n, "web/terminal/output", { data: Buffer.from(string).toString("base64") }); }
  const releaseReader = Promise.withResolvers();
  try {
    page.on("pageerror", e => errors.push(e.message));
    await fixture([id], ({peer, id, method, params}) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.177.4" });
      else if (method === "web/terminal/open") {
        sockets.push(peer); reply({ cwd: params.threadId ? "/project" : "/console", shell: "sh" });
      } else if (method === "web/terminal/write") {
        writes.push(Buffer.from(params.data,"base64").toString()); reply({});
      } else if (method === "web/terminal/resize") reply({});
      else {
        if (["turn/start","turn/steer","thread/queue/add"].includes(method)) turns.push(method);
        return false;
      }
      return true;
    })(page);
    await page.route("**/terminal-output.js", async route => { await releaseReader.promise; await route.fallback(); });
    await page.goto(origin + "/#token=test");
    await hit(page.locator(".session-row").first());
    await expect(page.locator("#attach-image")).toBeEnabled();
    await command("/terminal read report");
    await expect(page.locator("#notice")).toContainText("Open a terminal to read its output");
    await expect(composer).toHaveValue("/terminal read report");
    assert.equal(sockets.length,0);
    await hit(page.locator("#notice button"));
    await command("/terminal new");
    await expect(panel.locator("#terminal-directory")).toHaveText("/console");
    output(1,"\x1b]2;Background report\x07retained report line\r\n");
    send(1,"web/terminal/exit",{exitCode:0});
    await expect(tabs.locator('option[value="1"]')).toContainText("closed");
    await hit(panel.locator("#terminal-hide"));
    await command("/terminal here");
    await expect(panel.locator("#terminal-directory")).toHaveText("/project");
    output(2,"Active find target\r\n$ ");
    await hit(panel.getByRole("button", {name:"Maximize terminal panel"}));
    await hit(panel.getByRole("button", {name:"New terminal",exact:true}));
    await expect.poll(()=>sockets.length).toBe(3);
    await tabs.selectOption("2");
    await hit(panel.locator("#terminal-split"));
    await tabs.selectOption("2");
    await pane(2).locator(".xterm-helper-textarea").press("x");
    await hit(panel.getByRole("button",{name:"Find in terminal"}));
    const activeFind = panel.locator("#terminal-find-query");
    await activeFind.fill("Active find target");
    await expect(panel.locator("#terminal-find-count")).toHaveText("1 of 1");
    await hit(panel.getByRole("button",{name:"Search terminals",exact:true}));
    await search.fill("report");
    await search.evaluate(el=>el.setSelectionRange(1,5,"backward"));
    if (touch) {
      await hit(peek);
      await expect(peek).toHaveAttribute("aria-pressed","true");
      await hit(picker.getByRole("option"));
    } else {
      await search.focus();
      await page.keyboard.down("Shift");
      await page.keyboard.down("Enter");
      await page.keyboard.down("Enter");
      await expect(reader).toBeHidden();
      await page.keyboard.up("Enter");
      await page.keyboard.up("Shift");
    }
    await search.fill("2");
    await expect(search).toHaveAttribute("aria-activedescendant", "terminal-switch-option-2");
    releaseReader.resolve();
    await page.evaluate(async () => { await import("/terminal-output.js"); });
    await expect(reader).toBeHidden();
    await expect(search).toBeFocused();
    await search.fill("report");
    await search.evaluate(el => el.setSelectionRange(1, 5, "backward"));
    await search.press("Shift+Enter");
    await expect(text).toBeFocused();
    await expect(text).toHaveValue(/retained report line/);
    await expect(tabs).toHaveValue("2");
    await expect(pane(2)).toHaveAttribute("data-pane","first");
    await expect(pane(3)).toHaveAttribute("data-pane","second");
    await expect(activeFind).toHaveValue("Active find target");
    await hit(reader.getByRole("button",{name:"Close",exact:true}));
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("report");
    await expect(search).toHaveAttribute("aria-activedescendant","terminal-switch-option-1");
    assert.deepEqual(await search.evaluate(el=>[el.selectionStart,el.selectionEnd,el.selectionDirection]),[1,5,"backward"]);
    await search.press("Escape");
    await expect(panel.locator("#terminal-find-count")).toHaveText("1 of 1");
    await hit(panel.locator("#terminal-find-close"));
    await hit(panel.locator("#terminal-hide"));

    await command("/terminal read Background report");
    await expect(peek).toHaveAttribute("aria-pressed","true");
    await expect(panel).toBeHidden();
    await search.press("Enter");
    await expect(text).toBeFocused();
    await expect(panel).toBeHidden();
    await text.evaluate(el=>{
      const start=el.value.indexOf("retained report line");
      el.setSelectionRange(start,start+"retained report line".length);
      el.dispatchEvent(new Event("select",{bubbles:true}));
    });
    await hit(reader.locator("#terminal-output-add-draft"));
    await expect(reader).toBeHidden();
    await expect(picker).toBeHidden();
    await expect(composer).toHaveValue(["```text", "retained report line", "```"].join("\n"));
    await expect(composer).toBeFocused();
    await expect(panel).toBeHidden();
    await composer.press("Control+Backquote");
    await hit(panel.getByRole("button", { name: "Search terminals", exact: true }));
    await search.fill("#1");
    const match = picker.getByRole("option");
    await match.dispatchEvent("pointerdown", { isPrimary: true, button: 0, pointerType: "mouse" });
    await hit(peek);
    await match.dispatchEvent("click", { detail: 1 });
    await expect(reader).toBeHidden();
    await expect(search).toBeFocused();
    await expect(tabs).toHaveValue("2");
    await hit(match);
    await expect(text).toBeFocused();
    send(2, "web/terminal/accountChanged", {});
    await expect(reader).toBeHidden();
    await expect(picker).toBeHidden();
    await expect(page.locator("#terminal-switch-query")).toHaveValue("");
    await expect(page.locator("#terminal-switch-results")).toBeEmpty();
    assert.deepEqual(writes,["x"]); assert.deepEqual(turns,[]); assert.deepEqual(errors,[]);
  } finally { releaseReader.resolve(); await page.close(); }
}
(async()=>{
  const browser=await (process.argv.includes("--webkit")?webkit:chromium).launch();
  try { for(const touch of [false,true]) await check(browser,touch); }
  finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
