const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function wordPoint(row, text) {
  return row.evaluate((element, part) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let index = element.textContent.indexOf(part) + Math.min(1, part.length - 1);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (index < node.length) {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        const box = range.getBoundingClientRect();
        return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      }
      index -= node.length;
    }
    throw Error("Missing test word");
  }, text);
}

async function check(browser, { touch = true, word = "copyprobe", far, wrapped, alternate, closed, tracking, caret, composition, shift, separate, slow, scale = 1 }) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1280, height: 780 }, isMobile: touch, hasTouch: touch, deviceScaleFactor: scale,
  });
  let peer, cols;
  const writes = [];
  const notify = (method, params) => peer.send(JSON.stringify({ method, params }));
  const output = text => notify("web/terminal/output", { data: Buffer.from(text).toString("base64") });
  try {
    await fixture(["00000000-0000-4000-8000-000000000001"], request => {
      if (request.method === "web/terminal/open") {
        peer = request.peer;
        cols = request.params.cols;
        peer.send(JSON.stringify({ id: request.id, result: { shell: "sh", cwd: "/project" } }));
        output("Ready");
        return true;
      }
      if (request.method === "web/terminal/write") writes.push(request.params.data);
      else if (request.method !== "web/terminal/resize") return false;
      request.peer.send(JSON.stringify({ id: request.id, result: {} }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    const hit = el => touch ? el.tap() : el.click();
    await hit(page.getByRole("button", { name: "Toggle workspace terminal" }));
    const panel = page.locator("#workspace-terminal"), display = panel.locator(".xterm-rows");
    const field = panel.locator(".xterm-helper-textarea");
    await expect(display).toContainText("Ready");
    const prefix = wrapped ? " ".repeat(cols - 3) : far ? "Looking for " : "";
    const part = wrapped ? word.slice(3) : word;
    output((alternate ? "\x1b[?1049h" : "") + "\r\n" +
      Array.from({ length: 40 }, (_, i) => "Previous line " + i).join("\r\n") +
      "\r\n" + prefix + word + " output\r\n" + (far ? "Another line\r\nLast line\r\n" : "") + "$ ");
    const row = display.locator(":scope > div").filter({ hasText: part + " output" });
    await expect(row).toBeVisible();
    if (closed) {
      notify("web/terminal/exit", { exitCode: 0 });
      await expect(panel.getByRole("status")).toContainText("code 0");
    }
    if (tracking) {
      output("\x1b[?1000h\x1b[?1006h\x1b]2;Mouse tracking\x07");
      await expect(panel.locator("#terminal-tabs option:checked")).toContainText("Mouse tracking");
    }
    let ime;
    if (composition) {
      await field.focus();
      ime = await page.context().newCDPSession(page);
      await ime.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
      await expect(panel.locator(".composition-view.active")).toBeVisible();
    }
    await page.evaluate(async () => {
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      window.forwardedSelectionEvents = [];
      document.addEventListener("click", event => { window.shiftAtSelectionClick = event.shiftKey; }, true);
      for (const type of ["mousedown", "mouseup"])
        document.addEventListener(type, event => {
          if (!event.isTrusted && event.target.closest?.(".xterm-screen"))
            window.forwardedSelectionEvents.push(event.type);
        }, true);
    });
    let point = await wordPoint(row, part);
    if (caret) {
      const input = await field.boundingBox();
      assert(input && input.width > 0 && input.height > 0);
      point = { x: input.x + input.width / 2, y: input.y + input.height / 2 };
    }
    const before = writes.length;
    if (shift) await page.keyboard.down("Shift");
    if (touch) {
      await page.touchscreen.tap(point.x, point.y);
      if (slow) await page.waitForTimeout(750);
      await page.touchscreen.tap(separate ? point.x + 56 : point.x, point.y);
    } else await page.mouse.dblclick(point.x, point.y);
    if (shift) await page.keyboard.up("Shift");
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const forwarded = await page.evaluate(() => window.forwardedSelectionEvents);
    if (composition) {
      assert.deepEqual(forwarded, []);
      await expect(field).toBeFocused();
      await ime.send("Input.insertText", { text: "入" });
      await expect.poll(() => writes.slice(before).map(data => Buffer.from(data, "base64").toString()).join("")).toBe("入");
      await ime.detach();
      return;
    }
    if (tracking || caret || shift || separate || slow) {
      if (shift) assert.equal(await page.evaluate(() => window.shiftAtSelectionClick), true);
      assert.deepEqual(forwarded, []);
      if (caret) await expect(field).toBeFocused();
      return;
    }
    assert(forwarded.length === 0 || forwarded.join(",") === "mousedown,mouseup");
    // Use an event-local transfer so the test never needs the system clipboard.
    const copied = await field.evaluate(input => {
      const clipboardData = new DataTransfer();
      input.dispatchEvent(new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }));
      return clipboardData.getData("text/plain");
    });
    assert.equal(copied, word);
    await hit(panel.getByRole("button", { name: "Find in terminal" }));
    const query = panel.getByRole("searchbox");
    await expect(query).toHaveValue(word);
    assert.equal(writes.length, before);
    if (!closed) {
      await query.press("Escape");
      await expect(field).toBeFocused();
      await field.press("x");
      await expect.poll(() => Buffer.from(writes.at(-1) || "", "base64").toString()).toBe("x");
    }
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const options of [
      { touch: false }, {}, { word: "café" }, { word: "cafe\u0301", scale: 3 }, { word: "資料" },
      { word: "wrappingword", wrapped: true }, { far: true }, { closed: true },
      { alternate: true }, { tracking: true }, { caret: true }, { shift: true },
      { separate: true }, { slow: true },
    ]) await check(browser, options);
    if (browser.browserType().name() === "chromium") await check(browser, { composition: true });
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
