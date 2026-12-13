const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, viewport, touch) {
  const page = await browser.newPage({ viewport, hasTouch: touch, isMobile: touch });
  const ids = Array.from({ length: 24 }, (_, i) => "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"));
  const shells = [];
  let ongoing = false, turnRequests = 0;
  try {
    await fixture(ids, ({ peer, id, method, params }) => {
      if (["turn/start", "turn/steer", "turn/interrupt", "thread/queue/add"].includes(method)) turnRequests++;
      if (ongoing && ["thread/resume", "thread/read"].includes(method) && params.threadId === ids[15]) {
        peer.send(JSON.stringify({ id, result: {
          thread: { id: ids[15], name: "Working session", cwd: "/project", status: { type: "active", activeFlags: [] }, canAcceptDirectInput: true },
          initialTurnsPage: { data: [{ id: "running", status: "inProgress", items: [] }], nextCursor: null },
        } }));
        return true;
      }
      if (method === "web/terminal/open") {
        shells.push({ peer, size: params, input: "" });
        peer.send(JSON.stringify({ id, result: { shell: "sh", cwd: "/project" } }));
        peer.send(JSON.stringify({ method: "web/terminal/output", params: {
          data: Buffer.from("Shell ready " + shells.length).toString("base64"),
        } }));
        return true;
      }
      const shell = shells.find(item => item.peer === peer);
      if (method === "web/terminal/resize") shell.size = params;
      else if (method === "web/terminal/write") shell.input += Buffer.from(params.data, "base64").toString();
      else return false;
      peer.send(JSON.stringify({ id, result: {} }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const hit = control => touch ? control.tap() : control.click();
    const panel = page.locator("#workspace-terminal");
    const divider = panel.getByRole("separator", { name: "Terminal panel height" });
    const maximize = panel.getByRole("button", { name: "Maximize terminal panel" });
    const restore = panel.getByRole("button", { name: "Restore terminal panel" });
    const hide = panel.getByRole("button", { name: "Hide terminal panel" });
    const field = panel.locator("#terminal-pane-2 .xterm-helper-textarea");
    const workspace = page.locator("#workspace"), catalog = page.locator("#catalog");
    const row = catalog.locator(".session-row").nth(15);
    const dockHeight = async () => Math.round((await panel.boundingBox()).height);
    const listScroll = () => catalog.evaluate(el => el.scrollTop);
    const shellRows = () => shells.map(s => s.size.rows);
    const settle = () => page.evaluate(async () => {
      for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
    });
    const reachable = el => el.evaluate(control => {
      const b = control.getBoundingClientRect();
      return b.width > 0 && b.height > 0 && control.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
    });
    const fullWindow = async () => {
      const b = await panel.boundingBox(), size = page.viewportSize();
      return b && Math.abs(b.y) <= 1 && Math.abs(b.x) <= 1 &&
        Math.abs(b.width - size.width) <= 1 && Math.abs(b.height - size.height) <= 1;
    };

    await row.focus();
    await row.evaluate(el => el.scrollIntoView({ block: "end" }));
    await settle();
    const originalScroll = await listScroll();
    await row.press("Control+Backquote");
    await expect(panel.locator(".xterm-rows")).toContainText("Shell ready 1");
    await hit(panel.locator("#terminal-split"));
    await expect(panel.locator("#terminal-pane-2 .xterm-rows")).toContainText("Shell ready 2");
    await divider.press("Home");
    for (let i = 0; i < 3; i++) await divider.press("ArrowUp");
    await settle();
    const height = await dockHeight();
    await expect(divider).toHaveAttribute("aria-valuenow", String(height));
    const dockedScroll = await listScroll();
    await field.focus();
    await page.keyboard.insertText("unfinished");
    await expect.poll(() => shells[1].input).toBe("unfinished");
    const rowsBefore = shellRows();
    await hit(maximize);
    await expect.poll(fullWindow).toBe(true);
    await expect(workspace).toBeHidden();
    await expect(divider).toBeHidden();
    await expect.poll(() => shellRows().every((n, i) => n > rowsBefore[i])).toBe(true);
    await expect.poll(() => reachable(restore)).toBe(true);
    await expect.poll(() => reachable(hide)).toBe(true);
    await catalog.locator("#query").evaluate(el => el.focus());
    assert.equal(await page.locator("#query").evaluate(el => el === document.activeElement), false);
    assert.equal(await listScroll(), dockedScroll);
    await hit(restore);
    await expect.poll(dockHeight).toBe(height);
    await expect(workspace).toBeVisible();
    await expect.poll(listScroll).toBe(dockedScroll);
    await expect(panel.locator("#terminal-tabs")).toHaveValue("2");
    await expect.poll(shellRows).toEqual(rowsBefore);

    await divider.press("Enter");
    await expect(restore).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(dockHeight).toBe(height);
    await hit(maximize);
    const alternate = viewport.width < 560 ? { width: 740, height: 360 } : { width: 390, height: 780 };
    await page.setViewportSize(alternate);
    await expect.poll(fullWindow).toBe(true);
    await settle();
    await hit(restore);
    await expect.poll(dockHeight).toBe(Math.min(height, Math.floor(alternate.height * 0.75)));
    await page.setViewportSize(viewport);
    await expect.poll(dockHeight).toBe(height);
    await settle();

    await hit(maximize);
    await hit(panel.getByRole("button", { name: "Find in terminal" }));
    const find = panel.getByRole("searchbox");
    await find.fill("Shell ready 2");
    await expect(panel.locator("#terminal-find-count")).toHaveText("1 of 1");
    await expect.poll(() => reachable(restore)).toBe(true);
    await restore.press("Enter");
    if (touch && viewport.width < 560 && viewport.height <= 420) await expect(find).toBeFocused();
    await find.press("Escape");
    await hit(maximize);
    await hit(hide);
    await expect(panel).toBeHidden();
    await expect(workspace).toBeVisible();
    await expect(row).toBeFocused();
    await expect.poll(listScroll).toBe(originalScroll);
    await row.press("Control+Backquote");
    await expect.poll(dockHeight).toBe(height);
    await expect(field).toBeFocused();
    await page.keyboard.insertText(" command");
    await expect.poll(() => shells[1].input).toBe("unfinished command");
    assert.equal(shells[0].input, "");

    await hit(maximize);
    await hit(panel.getByRole("button", { name: "Close terminal", exact: true }));
    await expect(restore).toBeVisible();
    await hit(panel.getByRole("button", { name: "Close terminal", exact: true }));
    await expect(panel).toBeHidden();
    await expect(workspace).toBeVisible();
    assert.equal(shells.length, 2);

    ongoing = true;
    await hit(row);
    const composer = page.locator("#message");
    await composer.fill("/terminal maximize");
    await expect(page.locator("#send-label")).toHaveText("Steer");
    await hit(page.locator("#send"));
    await expect.poll(fullWindow).toBe(true);
    await expect(panel.locator(".xterm-rows")).toContainText("Shell ready 3");
    await hit(hide);
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue("");
    await composer.press("Control+Backquote");
    await expect.poll(dockHeight).toBe(height);
    await composer.fill("/terminal maximize");
    await hit(page.locator("#send"));
    await hit(hide);
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue("");
    await composer.press("Control+Backquote");
    await hit(maximize);
    await restore.press("Control+k");
    const finder = page.locator("#navigator[open]");
    await hit(finder.locator(`#navigator-session-${ids[0]}`));
    await expect(finder).toBeHidden();
    await expect(page.locator("#conversation-title")).toBeVisible();
    await expect(page.locator("#conversation-title")).toHaveText("Fixture 0");
    await expect.poll(dockHeight).toBe(height);
    await hit(maximize);
    shells[2].peer.send(JSON.stringify({ method: "web/terminal/accountChanged", params: {} }));
    await expect(panel).toBeHidden();
    await expect(workspace).toBeVisible();
    await expect(panel.locator("#terminal-tabs option")).toHaveCount(0);
    assert.equal(shells.length, 3);
    assert.equal(turnRequests, 0);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const [width, height, touch] of [[1280, 820, false], [390, 780, true], [740, 360, true], [320, 400, true]])
      await check(browser, { width, height }, touch);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
