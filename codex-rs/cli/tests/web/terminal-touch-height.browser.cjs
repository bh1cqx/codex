const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, width, height, touch) {
  const page = await browser.newPage({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
  const shells = [];
  const hit = control => touch ? control.tap() : control.click();
  function output(peer, text) {
    peer.send(JSON.stringify({ method: "web/terminal/output", params: { data: Buffer.from(text).toString("base64") } }));
  }
  try {
    await fixture(["00000000-0000-4000-8000-000000000001"], ({ peer, id, method, params }) => {
      if (method === "web/terminal/open") {
        shells.push({ peer, writes: [] });
        peer.send(JSON.stringify({ id, result: { shell: "sh", cwd: "/project" } }));
        output(peer, "Shell ready");
        return true;
      }
      if (method === "web/terminal/write") {
        shells.find(shell => shell.peer === peer).writes.push(Buffer.from(params.data, "base64").toString());
      } else if (method !== "web/terminal/resize") return false;
      peer.send(JSON.stringify({ id, result: {} }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    const launch = page.getByRole("button", { name: "Toggle workspace terminal" });
    const panel = page.locator("#workspace-terminal");
    const active = panel.locator(".terminal-screen:not([hidden])");
    const rows = active.locator(".xterm-rows");
    const rowCount = () => rows.locator(":scope > div").count();
    const panelHeight = async () => Math.round((await panel.boundingBox()).height);
    const keys = panel.locator("#terminal-touch-keys");
    await hit(launch);
    await expect(rows).toContainText("Shell ready");
    const initialHeight = await panelHeight();
    if (!touch) {
      assert(Math.abs(initialHeight - height * 0.32) <= 1);
      await expect(keys).toBeHidden();
      return;
    }
    await expect(keys).toBeVisible();
    const narrowShort = width < 560 && height <= 420;
    const browseSession = width === 740 && height === 360;
    const reading = width === 320 && height === 780;
    await expect.poll(rowCount).toBeGreaterThanOrEqual(narrowShort ? 2 : 4);
    assert(initialHeight <= Math.ceil(height * 0.60));
    if (reading) assert(Math.abs(initialHeight - height * 0.32) <= 1);
    const runningRows = await rowCount();
    if (browseSession) {
      await page.locator(".session-row").first().tap();
      await expect(page.locator("#conversation-title")).toBeVisible();
      await expect.poll(async () => (await page.locator("#history").boundingBox()).height).toBeGreaterThan(16);
      await expect(page.locator("#message")).toBeInViewport();
    }
    const first = shells[0].peer;
    output(first, "\r\n" + Array.from({ length: 60 }, (_, i) => "Log line " + i).join("\r\n") + "\r\nFinal output\r\n");
    await expect(rows).toContainText("Final output");
    const top = rows.locator(":scope > div").first();
    let anchor;
    if (!reading) {
      first.send(JSON.stringify({ method: "web/terminal/exit", params: { exitCode: 7 } }));
      await expect(panel.getByRole("status")).toContainText("code 7");
    } else {
      await active.locator(".xterm-helper-textarea").press("Shift+PageUp");
      await expect(rows).not.toContainText("Final output");
      anchor = await top.textContent();
      assert.match(anchor, /Log line/);
      first.close();
      await expect(panel.getByRole("status")).toContainText("disconnected");
    }
    await expect(keys).toBeHidden();
    await expect.poll(rowCount).toBeGreaterThanOrEqual(reading ? runningRows : 3);
    if (anchor) await expect(top).toHaveText(anchor);
    else await expect(rows).toContainText("Final output");
    assert.equal(await panelHeight(), initialHeight);

    await hit(panel.getByRole("button", { name: "Find in terminal" }));
    const query = panel.getByRole("searchbox");
    await query.fill("Log line 25");
    const count = panel.locator("#terminal-find-count");
    await expect(count).toHaveText("1 of 1");
    await expect(rows).toContainText("Log line 25");
    await expect.poll(() => rows.locator(":scope > div").evaluateAll(lines => {
      if (!lines.length) return 0;
      const bounds = lines[0].closest(".terminal-emulator").getBoundingClientRect();
      return lines.filter(line => {
        const r = line.getBoundingClientRect();
        return r.top >= bounds.top - 0.5 && r.bottom <= bounds.bottom + 0.5;
      }).length;
    })).toBeGreaterThanOrEqual(3);
    const actions = panel.getByRole("group", { name: "Terminal search actions" });
    if (narrowShort) {
      await expect(panel.locator(".terminal-toolbar")).toBeHidden();
      const close = panel.getByRole("button", { name: "Close terminal search" });
      const fixedControls = () => Promise.all([query, count, close].map(control => control.boundingBox()));
      const before = await fixedControls();
      assert(before[0].width >= 60);
      assert.equal(await count.evaluate(el => {
        const range = document.createRange(); range.selectNodeContents(el);
        return range.getClientRects().length;
      }), 1);
      await actions.evaluate(el => { el.scrollLeft = el.scrollWidth; });
      await expect.poll(() => actions.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
      assert.deepEqual(await fixedControls(), before);
      await expect(close).toBeInViewport();
      await query.focus();
      await page.keyboard.press("Tab");
      await expect(actions.getByRole("button", { name: "Previous match" })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(actions.getByRole("button", { name: "Next match" })).toBeFocused();
    } else {
      assert(await actions.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    }
    await query.press("Escape");
    await expect(panel.locator(".terminal-toolbar")).toBeVisible();
    await hit(panel.getByRole("button", { name: "New terminal" }));
    await expect(rows).toContainText("Shell ready");
    await expect(keys).toBeVisible();
    await hit(keys.getByRole("button", { name: "Esc", exact: true }));
    await expect.poll(() => shells[1].writes.join("")).toBe("\x1b");
    await hit(keys.getByRole("button", { name: "Right arrow" }));
    await expect.poll(() => shells[1].writes.join("")).toBe("\x1b\x1b[C");
    assert.deepEqual(shells[0].writes, []);
    await panel.locator("#terminal-tabs").selectOption("1");
    await expect(keys).toBeHidden();
    await panel.locator("#terminal-tabs").selectOption("2");
    await expect(keys).toBeVisible();

    const divider = panel.getByRole("separator");
    await divider.press("Home");
    await expect.poll(panelHeight).toBe(150);
    await hit(panel.getByRole("button", { name: "Hide terminal panel" }));
    if (browseSession) {
      const composer = page.locator("#message");
      await composer.fill("/terminal");
      await composer.press("Enter");
    } else await hit(launch);
    await expect.poll(panelHeight).toBe(150);
    await divider.dblclick();
    await expect.poll(panelHeight).toBe(initialHeight);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    await check(browser, 740, 360, true);
    await check(browser, 568, 320, true);
    await check(browser, 320, 360, true);
    await check(browser, 320, 780, true);
    await check(browser, 1280, 760, false);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
