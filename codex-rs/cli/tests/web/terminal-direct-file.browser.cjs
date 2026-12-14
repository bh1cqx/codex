const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({ viewport: { width: touch ? 320 : 1240, height: touch ? 420 : 800 }, isMobile: touch, hasTouch: touch });
  page.setDefaultTimeout(8000);
  const files = [], writes = [], errors = [];
  const hit = el => touch ? el.tap() : el.click();
  let socket;
  const send = text => socket.send(JSON.stringify({ method: "web/terminal/output", params: { data: Buffer.from(text).toString("base64") } }));
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.addInitScript(() => {
      window.confirmedLinks = [];
      window.confirm = message => { window.confirmedLinks.push(message); return false; };
    });
    await fixture(["00000000-0000-4000-8000-000000000001"], ({ peer, method, id, params }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "web/terminal/open") {
        socket = peer;
        reply({ shell: "sh", cwd: "/start" });
        send(["\x1b]7;file:///earlier\x07src/file.rs:2", '/project/file with spaces:2', '界 α src/first.rs:2 \x1b]7;file:///later\x07"src/quoted file.rs":2',
          "https://example.invalid/a.rs:2", "\x1b]8;;https://example.invalid/guide\x07/project/guide.rs:2\x1b]8;;\x07", "$ pending"].join("\r\n"));
      } else if (method === "web/terminal/resize") reply({});
      else if (method === "web/terminal/write") { writes.push(Buffer.from(params.data, "base64")); reply({}); }
      else return false;
      return true;
    })(page);
    await page.route("**/local-file/preview", route => {
      const path = route.request().postDataJSON().path;
      files.push(path);
      return route.fulfill({ json: { kind: "text", path, name: path.split("/").at(-1), text: "Heading\n" + path, size: 80, truncated: false } });
    });
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await hit(page.getByRole("button", { name: "Toggle workspace terminal" }));
    const panel = page.locator("#workspace-terminal");
    await hit(panel.getByRole("button", { name: "Maximize terminal panel" }));
    await expect(panel.locator(".xterm-rows")).toContainText("$ pending");
    const open = panel.getByRole("button", { name: "Open selected terminal file" });
    const chooser = page.getByRole("dialog", { name: "Open relative file" }), folder = chooser.getByRole("textbox");
    const viewer = page.locator("#file-preview");
    async function point(word, pane = panel) {
      const row = pane.locator(".xterm-rows > div").filter({ hasText: word }).last();
      return row.evaluate((el, w) => {
        let offset = el.textContent.indexOf(w) + 1;
        const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          if (offset < n.length) {
            const range = document.createRange();
            range.setStart(n, offset); range.setEnd(n, offset + 1);
            const b = range.getBoundingClientRect();
            return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
          }
          offset -= n.length;
        }
        throw Error("File text was not rendered");
      }, word);
    }
    async function selectLine(word, pane) {
      const { x, y } = await point(word, pane);
      if (touch) for (let i = 0; i < 3; i++) await page.touchscreen.tap(x, y);
      else await page.mouse.click(x, y, { clickCount: 3 });
    }
    async function selectClick(word, key) {
      const { x, y } = await point(word);
      if (key) await page.keyboard.down(key);
      await page.mouse.click(x, y);
      if (key) await page.keyboard.up(key);
    }
    async function checkFile(path) {
      await expect(viewer.locator('[data-line-target="2"]')).toHaveText(path);
      await expect(page.locator("#terminal-output-dialog")).toBeHidden();
      await hit(page.locator("#file-preview-close"));
      await expect(viewer).toBeHidden();
    }
    await expect(open).toBeHidden();
    await selectLine("with spaces");
    await expect(open).toBeVisible();
    if (touch) await hit(open);
    else { await open.focus(); await open.press("Enter"); }
    await checkFile("/project/file with spaces");
    await expect(open).toBeVisible();
    await selectLine("src/file.rs");
    await hit(open);
    await expect(folder).toHaveValue("/earlier");
    await folder.fill("/chosen");
    await hit(chooser.getByRole("button", { name: "Open file" }));
    await checkFile("/chosen/src/file.rs");
    const previous = files.slice();
    if (!touch) {
      await selectClick("src/first");
      await selectClick("example.invalid", "Control");
      const guide = await point("guide.rs");
      await page.mouse.move(guide.x, guide.y);
      await expect(panel.locator(".xterm-screen.xterm-cursor-pointer")).toBeVisible();
      await selectClick("guide.rs", "Control");
      await expect.poll(() => page.evaluate(() => window.confirmedLinks.at(-1))).toContain("https://example.invalid/guide");
      assert.deepEqual(files, previous);
      for (const [word, key, base] of [["src/first", "Control", "/earlier"], ["quoted file", "Meta", "/later"]]) {
        await selectClick(word, key);
        await expect(folder).toHaveValue(base);
        await hit(chooser.getByRole("button", { name: "Open file" }));
        await checkFile(base + (key === "Meta" ? "/src/quoted file.rs" : "/src/first.rs"));
      }
      assert.equal(writes.length, 0);
      send("\x1b[?1000h\x1b[?1006h");
      await page.waitForFunction(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(ok))));
      await selectClick("src/first", "Control");
      await expect(chooser).toBeHidden();
      await expect.poll(() => Buffer.concat(writes).includes(Buffer.from("\x1b[<"))).toBe(true);
    } else {
      const first = socket, pane = panel.locator("#terminal-pane-1");
      await hit(panel.getByRole("button", { name: "Split terminal view" }));
      await expect(panel.locator("#terminal-tabs")).toHaveValue("2");
      first.send(JSON.stringify({ method: "web/terminal/exit", params: { exitCode: 0 } }));
      await expect(panel.locator('#terminal-tabs option[value="1"]')).toContainText("closed");
      await selectLine("src/file.rs", pane);
      await expect(panel.locator("#terminal-tabs")).toHaveValue("1");
      await hit(open);
      await expect(folder).toHaveValue("/earlier");
      await hit(chooser.getByRole("button", { name: "Open file" }));
      await checkFile("/earlier/src/file.rs");
      assert.equal(writes.length, 0);
    }
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false, true]) await check(browser, touch); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
