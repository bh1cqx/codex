const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1200, height: touch ? 420 : 780 }, hasTouch: touch, isMobile: touch,
  });
  const hit = button => touch ? button.tap() : button.click();
  const thread = "00000000-0000-4000-8000-000000000001";
  const shells = [], sent = [], errors = [];
  const panel = page.locator("#workspace-terminal"), composer = page.locator("#message");
  const tabs = panel.locator("#terminal-tabs"), fresh = panel.getByRole("button", { name: "New split terminal" });
  const pane = n => panel.locator("#terminal-pane-" + n);
  const input = n => pane(n).locator(".xterm-helper-textarea");
  const hide = panel.getByRole("button", { name: "Hide terminal panel" });
  async function command(text) {
    await composer.fill(text);
    if (touch) await hit(page.locator("#send"));
    else await composer.press("Enter");
  }
  async function pair(left, right, focused) {
    await expect(pane(left)).toHaveAttribute("data-pane", "first");
    await expect(pane(right)).toHaveAttribute("data-pane", "second");
    await expect(pane(left).locator(".xterm-rows")).toContainText("Ready");
    await expect(pane(right).locator(".xterm-rows")).toContainText("Ready");
    await expect(tabs).toHaveValue(String(focused));
    await expect(input(focused)).toBeFocused();
  }
  try {
    page.on("pageerror", error => errors.push(error.message));
    await fixture([thread], ({ peer, id, method, params }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.177.4" });
      else if (method === "web/terminal/open") {
        shells.push({ peer, owner: params.threadId, writes: [] });
        reply({ cwd: params.threadId ? "/project" : "/console", shell: "sh" });
        peer.send(JSON.stringify({ method: "web/terminal/output", params: { data: Buffer.from("Ready\r\n").toString("base64") } }));
      } else if (method === "web/terminal/write") {
        shells.find(s => s.peer === peer).writes.push(Buffer.from(params.data, "base64").toString());
        reply({});
      } else if (method === "web/terminal/resize") reply({});
      else {
        if (["turn/start", "turn/steer", "thread/queue/add"].includes(method)) sent.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await hit(page.locator(".session-row").first());
    await expect(page.locator("#attach-image")).toBeEnabled();
    await composer.press("Control+Shift+5");
    await expect(panel).toBeHidden();
    assert.equal(shells.length, 0);

    await command("/terminal  SpLiT   NeW");
    await pair(1, 2, 2);
    assert.deepEqual(shells.map(s => s.owner), [undefined, undefined]);
    await input(2).press("x");
    await expect.poll(() => shells[1].writes.join("")).toBe("x");
    await hit(panel.getByRole("button", { name: "Split terminal view", exact: true }));
    await expect(pane(1)).toBeHidden();
    await hit(fresh);
    await pair(3, 2, 3);
    await expect(tabs.locator('option[value="1"]')).toHaveCount(1);

    await hit(hide);
    await expect(composer).toBeFocused();
    await command("/terminal here");
    await pair(4, 2, 4);
    await expect(panel.locator("#terminal-directory")).toHaveText("/project");
    assert.equal(shells[3].owner, thread);
    await input(4).focus();
    await page.keyboard.down("Control");
    await page.keyboard.down("Shift");
    await page.keyboard.down("Digit5");
    await page.keyboard.down("Digit5");
    await page.keyboard.up("Digit5");
    await page.keyboard.up("Shift");
    await page.keyboard.up("Control");
    await pair(4, 5, 5);
    assert.equal(shells[4].owner, thread);
    assert.equal(shells.length, 5);

    await fresh.dispatchEvent("pointerdown", { isPrimary: true, button: 0, pointerType: "mouse" });
    await tabs.selectOption("4");
    await fresh.dispatchEvent("click", { detail: 1 });
    await expect(tabs.locator("option")).toHaveCount(5);
    shells[3].peer.send(JSON.stringify({ method: "web/terminal/exit", params: { exitCode: 0 } }));
    await expect(tabs.locator('option[value="4"]')).toContainText("closed");
    await fresh.focus();
    await page.keyboard.down("Enter");
    await expect(tabs.locator("option")).toHaveCount(5);
    await page.keyboard.up("Enter");
    await pair(4, 6, 6);
    assert.equal(shells[5].owner, thread);
    await expect(pane(4).locator(".xterm-rows")).toContainText("Ready");
    assert.deepEqual(shells.map(s => s.writes.join("")), ["", "x", "", "", "", ""]);
    assert.deepEqual(sent, []);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false, true]) await check(browser, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
