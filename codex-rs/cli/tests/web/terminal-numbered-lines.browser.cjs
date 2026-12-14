const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, viewport, touch) {
  const page = await browser.newPage({ viewport, hasTouch: touch, isMobile: touch });
  const hit = element => touch ? element.tap() : element.click();
  const lines = Array.from({ length: 360 }, (_, index) => "Build event " + (index + 1));
  lines[80] = "文🙂 ".repeat(35) + "end";
  lines[169] = "";
  let shell, writes = 0;
  try {
    await page.addInitScript(() => {
      window.copiedOutput = [];
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async text => window.copiedOutput.push(text),
      } });
    });
    await fixture(["00000000-0000-4000-8000-000000000001"], ({ peer, id, method }) => {
      if (method === "web/terminal/open") {
        shell = peer;
        peer.send(JSON.stringify({ id, result: { shell: "sh", cwd: "/workspace" } }));
      } else if (method === "web/terminal/resize" || method === "web/terminal/write") {
        if (method.endsWith("/write")) writes++;
        peer.send(JSON.stringify({ id, result: {} }));
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await hit(page.getByRole("button", { name: "Toggle workspace terminal" }));
    const panel = page.locator("#workspace-terminal");
    await expect.poll(() => !!shell).toBe(true);
    shell.send(JSON.stringify({ method: "web/terminal/output", params: {
      data: Buffer.from(lines.join("\r\n")).toString("base64"),
    } }));
    await expect(panel.locator(".xterm-rows")).toContainText("Build event 360");
    shell.send(JSON.stringify({ method: "web/terminal/exit", params: { exitCode: 0 } }));
    await expect(panel.getByRole("status")).toContainText("exited");
    await hit(panel.getByRole("button", { name: "Read terminal output" }));
    const dialog = page.getByRole("dialog", { name: "Terminal output", exact: true });
    const field = dialog.getByRole("textbox"), select = dialog.getByRole("button", { name: "Select lines" });
    const form = dialog.getByRole("form", { name: "Select numbered output lines" });
    const from = form.getByRole("spinbutton", { name: "From line number" });
    const through = form.getByRole("spinbutton", { name: "Through line number (optional)" });
    const go = form.getByRole("button", { name: "Go", exact: true });
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    const selected = () => field.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd));
    await expect(field).toHaveValue(lines.join("\n"));
    if (touch) await hit(select);
    else {
      await field.press("Control+g");
      await expect(from).toBeFocused();
    }
    await expect(form).toContainText("Lines 1–360");
    await expect(go).toBeDisabled();
    for (const el of [field, from, through, go, close]) {
      const visible = await el.evaluate(node => {
        const r = node.getBoundingClientRect();
        return r.height >= 20 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
          node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      });
      assert(visible, await el.getAttribute("id"));
    }
    await from.fill("361");
    await expect(from).toHaveAttribute("aria-invalid", "true");
    await expect(go).toBeDisabled();
    await from.fill("231");
    await through.fill("0");
    await expect(through).toHaveAttribute("aria-invalid", "true");
    await expect(go).toBeDisabled();
    await through.fill("77");
    if (touch) await hit(go);
    else await through.press("Enter");
    const expected = lines.slice(76, 231).join("\n");
    await expect(form).toBeHidden();
    await expect(field).toBeFocused();
    assert.equal(await selected(), expected);
    assert.equal(await field.evaluate(el => el.selectionDirection), "backward");
    await hit(dialog.getByRole("button", { name: "Copy selection" }));
    assert.deepEqual(await page.evaluate(() => window.copiedOutput), [expected]);
    const scroll = await field.evaluate(el => el.scrollTop);
    await hit(select);
    await from.fill("90");
    await from.press("Escape");
    await expect(form).toBeHidden();
    await expect(field).toBeFocused();
    assert.equal(await selected(), expected);
    assert.equal(await field.evaluate(el => el.scrollTop), scroll);

    await field.press("Meta+g");
    await expect(from).toBeFocused();
    await expect(through).toHaveValue("");
    await from.fill("170");
    await go.focus();
    await page.keyboard.down("Enter");
    await from.evaluate(el => { el.value = "171"; el.dispatchEvent(new Event("input", { bubbles: true })); });
    await page.keyboard.up("Enter");
    await expect(form).toBeVisible();
    await from.fill("170");
    await hit(go);
    assert.equal(await selected(), "\n");
    await hit(select);
    await from.fill("81");
    await hit(go);
    assert.equal(await selected(), lines[80]);
    await field.press("Control+f");
    const query = dialog.getByRole("searchbox");
    await expect(query).toHaveValue(lines[80]);
    await query.press("Control+g");
    await expect(query).toBeHidden();
    await expect(from).toBeFocused();
    await from.fill("360");
    await hit(go);
    assert.equal(await selected(), "Build event 360");
    await hit(close);
    await hit(panel.getByRole("button", { name: "Read terminal output" }));
    await hit(select);
    await expect(from).toHaveValue("");
    await expect(through).toHaveValue("");
    assert.equal(writes, 0);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    await check(browser, { width: 1200, height: 780 }, false);
    await check(browser, { width: 320, height: 400 }, true);
    await check(browser, { width: 568, height: 320 }, true);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
