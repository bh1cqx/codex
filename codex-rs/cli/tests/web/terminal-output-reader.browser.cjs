const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({ viewport: touch ? { width: 320, height: 400 } : { width: 1080, height: 780 }, hasTouch: touch, isMobile: touch });
  const hit = el => touch ? el.tap() : el.click();
  const writes = [], shells = [];
  try {
    await page.addInitScript(() => {
      window.copies = [];
      Object.defineProperty(navigator, "clipboard", { value: {
        async writeText(text) {
          if (window.delayCopy) await new Promise(done => { window.finishCopy = done; });
          if (window.denyCopy) throw Error("Clipboard unavailable");
          window.copies.push(text);
        },
      } });
    });
    await fixture(["00000000-0000-4000-8000-000000000001"], ({ peer, id, method, params }) => {
      const send = message => peer.send(JSON.stringify(message));
      if (method === "web/terminal/open") {
        shells.push({ peer, cols: params.cols, output(text) {
          send({ method: "web/terminal/output", params: { data: Buffer.from(text).toString("base64") } });
        } });
        send({ id, result: { shell: "sh", cwd: "/workspace" } });
        shells.at(-1).output("Ready");
      } else if (method === "web/terminal/resize") {
        shells.find(s => s.peer === peer).cols = params.cols;
        send({ id, result: {} });
      } else if (method === "web/terminal/write") {
        writes.push(params.data);
        send({ id, result: {} });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await hit(page.getByRole("button", { name: "Toggle workspace terminal" }));
    const panel = page.locator("#workspace-terminal"), rows = panel.locator(".xterm-rows");
    await expect(rows).toContainText("Ready");
    await hit(panel.getByRole("button", { name: "Maximize terminal panel" }));
    const shell = shells[0], wrap = "x".repeat(shell.cols - 1) + "界 e\u0301 🙂 end";
    const gap = "ab" + " ".repeat(shell.cols - 3) + "界Z";
    const lines = ["First", "second", "third", "", wrap, gap, "final", "$ pending"];
    shell.output("\x1b[2J\x1b[HFirst\r\n\x1b[31msecond\x1b[0m\r\nthird\r\n\r\n" + wrap +
      `\r\nab\x1b[${shell.cols}G界Z\r\nprogress\r\x1b[2Kfinal\r\n$ pending`);
    await expect(rows).toContainText("$ pending");
    const read = panel.getByRole("button", { name: "Read terminal output" });
    const dialog = page.getByRole("dialog", { name: "Terminal output", exact: true });
    const field = dialog.getByRole("textbox"), range = dialog.getByRole("button", { name: "Select lines" });
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    const copy = dialog.getByRole("button", { name: "Copy selection" });
    const command = dialog.getByRole("combobox", { name: "Select command and output" });
    await hit(read);
    await expect(field).toBeFocused();
    await expect(command).toBeHidden();
    await expect(field).toHaveValue(lines.join("\n"));
    await expect(field).toHaveAttribute("readonly", "");
    await hit(dialog.getByRole("button", { name: "Copy all" }));
    await expect.poll(() => page.evaluate(() => window.copies)).toEqual([lines.join("\n")]);
    shell.output("\r\nNew output");
    await expect(rows).toContainText("New output");
    await expect(field).toHaveValue(lines.join("\n"));

    if (touch) {
      const width = (await dialog.getByRole("button", { name: "Copy all" }).boundingBox()).width;
      await hit(range);
      await expect(copy).toBeDisabled();
      assert.equal((await copy.boundingBox()).width, width);
      const cell = await field.evaluate(el => {
        el.scrollTop = 0;
        const box = el.getBoundingClientRect(), style = getComputedStyle(el);
        return {
          x: box.left + el.clientLeft + parseFloat(style.paddingLeft) + 6,
          top: box.top + el.clientTop + parseFloat(style.paddingTop),
          height: parseFloat(style.lineHeight),
        };
      });
      await page.touchscreen.tap(cell.x, cell.top + cell.height / 2);
      await page.touchscreen.tap(cell.x, cell.top + cell.height * 2.5);
      await hit(copy);
      await expect.poll(() => page.evaluate(() => window.copies.at(-1))).toBe("First\nsecond\nthird");
    }

    // Enter chooses the line under the native caret. The second choice can precede the first.
    await hit(range);
    await field.press("Control+Home");
    await field.press("ArrowDown");
    await field.press("ArrowDown");
    await field.press("Enter");
    await expect(dialog.locator("#terminal-output-hint")).toContainText("last line");
    await field.press("Control+Home");
    await field.press("Enter");
    await expect(range).toHaveAttribute("aria-pressed", "false");
    await hit(copy);
    await expect.poll(() => page.evaluate(() => window.copies.at(-1))).toBe("First\nsecond\nthird");

    await hit(range);
    await field.press("End");
    await field.press("Enter");
    await field.press("Escape");
    await expect(dialog).toBeVisible();
    await expect(range).toHaveAttribute("aria-pressed", "false");
    assert.equal(await field.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), "First\nsecond\nthird");
    await page.evaluate(() => { window.delayCopy = window.denyCopy = true; });
    await hit(copy);
    await expect.poll(() => page.evaluate(() => typeof window.finishCopy)).toBe("function");
    await hit(range);
    await field.press("End");
    await field.press("Enter");
    await field.press("Enter");
    await page.evaluate(() => { window.finishCopy(); window.finishCopy = undefined; });
    const manual = page.getByRole("dialog", { name: "Clipboard unavailable" });
    await expect(manual).toBeHidden();
    await expect(field).toBeFocused();
    await hit(copy);
    await expect.poll(() => page.evaluate(() => typeof window.finishCopy)).toBe("function");
    await hit(close);
    await hit(read);
    await expect(field).toHaveValue(lines.join("\n") + "\nNew output");
    await page.evaluate(() => { window.finishCopy(); window.delayCopy = false; });
    await expect(manual).toBeHidden();
    await hit(dialog.getByRole("button", { name: "Copy all" }));
    await expect(manual.getByRole("textbox")).toHaveValue(lines.join("\n") + "\nNew output");
    await hit(manual.getByRole("button", { name: "Close" }));
    await hit(close);
    await expect(page.locator("#terminal-output-text")).toHaveValue("");

    // Full-screen applications have a separate buffer and can leave the cursor above the last text.
    shell.output("\x1b[?1049h\x1b[HApplication\r\n\r\nFooter\x1b[H");
    await expect(rows).toContainText("Application");
    await hit(read);
    await expect(field).toHaveValue("Application\n\nFooter");
    await hit(close);
    shell.output("\x1b[?1049l");
    await expect(rows).toContainText("New output");
    shell.peer.send(JSON.stringify({ method: "web/terminal/exit", params: { exitCode: 0 } }));
    await expect(panel.getByRole("status")).toContainText("exited");
    await hit(read);
    await expect(field).toHaveValue(lines.join("\n") + "\nNew output");
    await expect(field).toHaveAccessibleName(/closed/);
    await hit(close);
    await hit(panel.getByRole("button", { name: "New terminal", exact: true }));
    await expect(panel.locator(".terminal-screen:visible .xterm-rows")).toContainText("Ready");
    await hit(read);
    await expect(field).toHaveValue("Ready");
    await hit(close);
    await page.evaluate(() => { window.delayCopy = window.denyCopy = false; });
    const mark = code => `\x1b]133;${code}\x07`;
    const report = value => mark("A") + "build>\x1b[9G" + mark("B") + value + "\r\n" + mark("C");
    const longCommand = "printf " + "x".repeat(shells[1].cols + 3) + "界";
    const firstOutput = "first row\n\n$ prompt-like output";
    const unknown = ["D", "D;", "D;not-a-code", "D;-1", "D;0x5", "D;1.5", "D;9007199254740992", "A;9"];
    const noStatus = unknown.map((code, index) => report("job " + index) + "done\r\n" + mark(code)).join("");
    shells[1].output("\r\n" + report(longCommand) + firstOutput.replaceAll("\n", "\r\n") + "\r\n" + mark("D;0") +
      report("repeat") + "one\x1b[18G" + mark("D;7") + "\r\n" + noStatus +
      report("repeat") + "two\r\n" + mark("D;255;aid=1") + report("repeat") + "in progress");
    await expect(panel.locator(".terminal-screen:visible .xterm-rows")).toContainText("in progress");
    await hit(read);
    const options = command.locator("option"), failures = command.locator('optgroup[label="Failed commands"] option');
    await expect(failures).toHaveText(["Exit 7 · repeat", "Exit 255 · repeat"]);
    await expect(options).toHaveText([
      "Select command…", "Exit 7 · repeat", "Exit 255 · repeat", "Exit 0 · " + longCommand,
      ...unknown.map((_, index) => "No exit status · job " + index), "No exit status · repeat",
    ]);
    await command.selectOption({ label: "Exit 0 · " + longCommand });
    await hit(copy);
    await expect.poll(() => page.evaluate(() => window.copies.at(-1))).toBe(longCommand + "\n" + firstOutput);
    await hit(dialog.getByRole("button", { name: "Find in terminal output" }));
    await dialog.getByRole("searchbox").fill("prompt-like");
    await command.selectOption({ label: "Exit 7 · repeat" });
    await expect(dialog.getByRole("searchbox")).toBeHidden();
    await expect(command).toHaveValue("1");
    assert.equal(await field.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), "repeat\none");
    await command.selectOption({ label: "Exit 255 · repeat" });
    await hit(copy);
    await expect.poll(() => page.evaluate(() => window.copies.at(-1))).toBe("repeat\ntwo");
    await hit(dialog.getByRole("button", { name: "Download terminal output" }));
    const [saved] = await Promise.all([
      page.waitForEvent("download"), hit(dialog.getByRole("menuitem", { name: "Selection" })),
    ]);
    assert.equal(await readFile(await saved.path(), "utf8"), "repeat\ntwo");
    shells[1].output(" and finished\r\n" + mark("D;3") + report("next") + "more");
    await command.selectOption({ label: "No exit status · repeat" });
    assert.equal(await field.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), "repeat\nin progress");
    await hit(close);
    await hit(read);
    await expect(failures).toHaveText(["Exit 7 · repeat", "Exit 255 · repeat", "Exit 3 · repeat"]);
    await command.selectOption({ label: "Exit 3 · repeat" });
    assert.equal(await field.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), "repeat\nin progress and finished");
    await hit(close);
    shells[1].output("\x1b[?1049h\x1b[HAlternate");
    await expect(panel.locator(".terminal-screen:visible .xterm-rows")).toContainText("Alternate");
    await hit(read);
    await expect(command).toBeHidden();
    shells[1].peer.send(JSON.stringify({ method: "web/terminal/accountChanged", params: {} }));
    await expect(dialog).toBeHidden();
    await expect(panel).toBeHidden();
    await expect(page.locator("#terminal-output-text")).toHaveValue("");
    await expect(page.locator("#terminal-output-name")).toBeEmpty();
    assert.deepEqual(writes, []);
  } finally { await page.close(); }
}

async function delayedReader(browser) {
  const page = await browser.newPage();
  const ready = Promise.withResolvers(), first = Promise.withResolvers(), retry = Promise.withResolvers();
  let attempts = 0, shells = 0;
  try {
    await fixture([], ({ id, method, peer }) => {
      if (method !== "web/terminal/open") return false;
      shells++;
      ready.resolve(() => {
        peer.send(JSON.stringify({ id, result: { shell: "sh", cwd: "/project" } }));
        peer.send(JSON.stringify({ method: "web/terminal/output", params: { data: btoa("Retained shell") } }));
      });
      return true;
    })(page);
    await page.route(/\/terminal-output\.js(?:\?|$)/, async route => {
      if (++attempts === 1) {
        await first.promise;
        return route.abort("internetdisconnected");
      }
      await retry.promise;
      return route.fallback();
    });
    await page.goto(origin + "/#token=test");
    await page.locator("#toggle-workspace-terminal").click();
    const opened = await ready.promise;
    assert.equal(attempts, 0);
    opened();
    await expect.poll(() => attempts).toBe(1);
    const read = page.locator("#terminal-read-output");
    await read.click();
    first.resolve();
    await expect(page.locator("#notice")).toContainText("Could not load terminal output");
    await read.click();
    await expect.poll(() => attempts).toBe(2);
    await page.locator("#terminal-hide").click();
    retry.resolve();
    const dialog = page.locator("#terminal-output-dialog");
    await expect(dialog).toHaveCount(0);
    await page.locator("#toggle-workspace-terminal").click();
    await read.click();
    await expect(dialog.getByRole("textbox")).toHaveValue(/Retained shell/);
    assert.deepEqual({ attempts, shells }, { attempts: 2, shells: 1 });
  } finally {
    first.resolve();
    retry.resolve();
    await page.close();
  }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    await delayedReader(browser);
    for (const touch of [false, true]) await check(browser, touch);
  }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
