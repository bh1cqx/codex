const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1280, height: touch ? 400 : 800 }, hasTouch: touch, isMobile: touch,
  });
  const hit = button => touch ? button.tap() : button.click();
  let typedShell;
  const thread = "00000000-0000-4000-8000-000000000001", shells = [], writes = [], turns = [], errors = [];
  const panel = page.locator("#workspace-terminal"), composer = page.locator("#message");
  const tabs = panel.locator("#terminal-tabs"), divider = panel.locator("#terminal-pane-divider");
  const swap = panel.locator("#terminal-swap"), sheet = page.getByRole("dialog", { name: "Terminal actions", exact: true });
  const trigger = panel.getByRole("button", { name: "Terminal actions", exact: true }), hide = panel.locator("#terminal-hide");
  const pane = n => panel.locator("#terminal-pane-" + n), input = n => pane(n).locator(".xterm-helper-textarea");
  async function command(value) {
    await composer.fill(value);
    if (touch) await hit(page.locator("#send")); else await composer.press("Enter");
  }
  async function order(first, second, active) {
    await expect(pane(first)).toHaveAttribute("data-pane", "first");
    await expect(pane(second)).toHaveAttribute("data-pane", "second");
    await expect(tabs).toHaveValue(String(active));
    assert.deepEqual(await tabs.locator('optgroup[label="Split panes"] option').evaluateAll(os => os.map(o => Number(o.value))), [first, second]);
  }
  try {
    page.on("pageerror", error => errors.push(error.message));
    await fixture([thread], ({ peer, id, method, params }) => {
      const reply = value => peer.send(JSON.stringify({ id, result: value }));
      if (method === "initialize") reply({ userAgent: "codex/0.177.4" });
      else if (method === "web/terminal/open") {
        shells.push(peer); reply({ cwd: "/project", shell: "sh" });
        peer.send(JSON.stringify({ method: "web/terminal/output", params: { data: Buffer.from("Sample output\r\n$ ").toString("base64") } }));
      } else if (method === "web/terminal/write") { typedShell = peer; writes.push(Buffer.from(params.data, "base64").toString()); reply({}); }
      else if (method === "web/terminal/resize") reply({});
      else { if (["turn/start","turn/steer","thread/queue/add"].includes(method)) turns.push(method); return false; }
      return true;
    })(page);
    await page.goto(origin + "/#token=test"); await hit(page.locator(".session-row").first());
    await expect(page.locator("#attach-image")).toBeEnabled();
    await command("/terminal swap");
    await expect(page.locator("#notice")).toContainText("Open a split terminal to swap its panes");
    await expect(panel).toBeHidden(); await expect(composer).toHaveValue("/terminal swap");
    assert.equal(shells.length, 0); await hit(page.locator("#notice button"));
    await command("/terminal split new"); await order(1, 2, 2);
    await expect(pane(2).locator(".xterm-rows")).toContainText("Sample output");
    await hit(panel.getByRole("button", { name: "Maximize terminal panel" }));
    await input(2).press("x"); await expect.poll(() => writes.join("")).toBe("x");
    await divider.focus(); await divider.press(touch ? "ArrowDown" : "ArrowRight");
    const share = Number(await divider.getAttribute("aria-valuenow")); assert(share > 50);
    const initial = page.viewportSize(), rotated = touch ? { width: 920, height: 620 } : { width: 390, height: 780 };
    await page.setViewportSize(rotated);
    await expect(divider).toHaveAttribute("aria-orientation", touch ? "vertical" : "horizontal");
    await divider.focus(); await divider.press(touch ? "ArrowLeft" : "ArrowUp");
    const otherShare = Number(await divider.getAttribute("aria-valuenow")); assert(otherShare < 50);
    await page.setViewportSize(initial); await expect(divider).toHaveAttribute("aria-valuenow", String(share));
    await hit(panel.getByRole("button", { name: "Find in terminal" }));
    const query = page.locator("#terminal-find-query"); await query.fill("Sample output");
    await expect(panel.locator("#terminal-find-count")).toHaveText("1 of 1");
    if (touch) {
      await hit(trigger); await hit(sheet.getByRole("button", { name: "Swap terminal panes" })); await expect(sheet).toBeHidden();
    } else {
      await divider.focus(); await page.keyboard.down("Enter"); await page.keyboard.down("Enter");
      await order(1, 2, 2); await page.keyboard.up("Enter"); await expect(divider).toBeFocused();
    }
    await order(2, 1, 2); await expect(divider).toHaveAttribute("aria-valuenow", String(100 - share));
    await expect(query).toHaveValue("Sample output"); await expect(panel.locator("#terminal-find-count")).toHaveText("1 of 1");
    await page.setViewportSize(rotated); await expect(divider).toHaveAttribute("aria-valuenow", String(100 - otherShare));
    await order(2, 1, 2); await expect(query).toHaveValue("Sample output");
    await page.setViewportSize(initial); await expect(divider).toHaveAttribute("aria-valuenow", String(100 - share));
    await hit(page.locator("#terminal-find-close")); await hit(panel.locator("#terminal-split"));
    await expect(pane(1)).toBeHidden(); await expect(swap).toHaveAccessibleName("Swap saved split panes");
    await hit(hide); await command("/terminal swap"); await expect(pane(1)).toBeHidden(); await expect(tabs).toHaveValue("2");
    assert.deepEqual(await tabs.locator('optgroup[label="Saved split"] option').evaluateAll(os => os.map(o => Number(o.value))), [1,2]);
    await hit(panel.locator("#terminal-split")); await order(1,2,2); await expect(divider).toHaveAttribute("aria-valuenow", String(share));

    await swap.dispatchEvent("pointerdown", { isPrimary:true, button:0, pointerType:"mouse" });
    await hit(panel.getByRole("button", { name: "New split terminal" })); await order(3,2,3);
    await expect(pane(3).locator(".xterm-rows")).toContainText("Sample output");
    await swap.dispatchEvent("click", { detail:1 }); await order(3,2,3);
    typedShell.send(JSON.stringify({ method:"web/terminal/exit", params:{ exitCode:0 } }));
    await expect(tabs.locator('option[value="2"]')).toContainText("closed");
    await hit(swap); await order(2,3,3); await expect(pane(2).locator(".xterm-rows")).toContainText("Sample output");
    await hit(panel.getByRole("button", { name: "Close terminal", exact:true })); await expect(swap).toBeHidden();
    assert.equal(shells.length,3); assert.deepEqual(writes,["x"]); assert.deepEqual(turns,[]); assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}
(async()=>{
  const browser=await (process.argv.includes("--webkit")?webkit:chromium).launch();
  try { for (const touch of [false,true]) await check(browser,touch); }
  finally { await browser.close(); }
})().catch(error=>{ console.error(error); process.exitCode=1; });
