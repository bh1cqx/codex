const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const shortcut = "Control+Shift+Backquote";
const toggle = "Control+Backquote";
const thread = "00000000-0000-4000-8000-000000000001";

async function verify(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1280, height: 790 }, isMobile: touch, hasTouch: touch,
  });
  page.setDefaultTimeout(8000);
  const shells = [], turns = [], errors = [];
  let releaseModule, finishSecondOpen;
  const loading = new Promise(done => { releaseModule = done; });
  const hit = element => touch ? element.tap() : element.click();
  try {
    page.on("pageerror", error => errors.push(error.message));
    await fixture([thread], ({ peer, id, method, params }) => {
      if (["turn/start", "turn/steer", "thread/queue/add"].includes(method)) turns.push(method);
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "web/terminal/open") {
        const number = shells.length + 1;
        shells.push({ peer, input: [] });
        const opened = () => {
          reply({ cwd: "/project", shell: "sh" });
          peer.send(JSON.stringify({ method: "web/terminal/output", params: { data: Buffer.from("Shell " + number + " ready").toString("base64") } }));
        };
        if (number === 2) finishSecondOpen = opened;
        else opened();
      } else if (method === "web/terminal/write") {
        shells.find(shell => shell.peer === peer).input.push(Buffer.from(params.data, "base64").toString());
        reply({});
      } else if (method === "web/terminal/resize") reply({});
      else return false;
      return true;
    })(page);
    await page.route("**/xterm.js", async route => { await loading; await route.fallback(); });
    await page.goto(origin + "/#token=test");
    await hit(page.locator(".session-row").first());
    const composer = page.locator("#message"), panel = page.locator("#workspace-terminal");
    const tabs = panel.getByRole("combobox", { name: "Active terminal" });
    const options = tabs.locator("option"), active = panel.locator(".terminal-screen:not([hidden])");
    const input = active.locator(".xterm-helper-textarea"), rows = active.locator(".xterm-rows");
    const plus = panel.getByRole("button", { name: "New terminal", exact: true });
    await composer.fill("Keep this draft");
    await composer.press(shortcut);
    await expect(panel).toBeVisible();
    await expect(options).toHaveCount(1);
    await expect(panel.locator("#terminal-status")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(composer).toHaveValue("Keep this draft");
    assert.equal(shells.length, 0);
    // Closing a second shell before the emulator loads cancels its pending open.
    await page.keyboard.press(shortcut);
    await expect(options).toHaveCount(2);
    await hit(panel.getByRole("button", { name: "Close terminal", exact: true }));
    await expect(options).toHaveCount(1);
    await expect(panel.locator("#terminal-status")).toBeFocused();
    if (touch) await composer.focus();
    releaseModule();
    await expect(rows).toContainText("Shell 1 ready");
    if (touch) await expect(composer).toBeFocused();
    else await expect(input).toBeFocused();
    await expect(plus).toHaveAttribute("aria-keyshortcuts", "Control+Shift+`");
    await input.press("a");
    await expect.poll(() => shells[0].input.join("")).toBe("a");

    // Repeated keydowns while the chord is held create one shell.
    await page.keyboard.down("Control"); await page.keyboard.down("Shift");
    await page.keyboard.down("Backquote"); await page.keyboard.down("Backquote");
    await page.keyboard.up("Backquote"); await page.keyboard.up("Shift"); await page.keyboard.up("Control");
    await expect.poll(() => typeof finishSecondOpen).toBe("function");
    await expect(options).toHaveCount(2); await expect(input).toBeFocused();
    const second = await tabs.inputValue();
    await input.press("b");
    assert.deepEqual(shells.map(s => s.input.join("")), ["a", ""]);
    finishSecondOpen();
    await expect(rows).toContainText("Shell 2 ready");
    await expect.poll(() => shells[1].input.join("")).toBe("b");
    await tabs.selectOption("1"); await expect(rows).toContainText("Shell 1 ready");
    await expect(input).toBeFocused();
    await page.keyboard.insertText("資料");
    await expect.poll(() => shells[0].input.join("")).toBe("a資料");
    let originalInput = "a資料";
    if (browser.browserType().name() === "chromium") {
      const ime = await page.context().newCDPSession(page);
      await ime.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
      await expect(active.locator(".composition-view.active")).toBeVisible();
      await ime.send("Input.insertText", { text: "入" });
      originalInput += "入";
      await expect.poll(() => shells[0].input.join("")).toBe(originalInput);
      await ime.detach();
    }
    // Programs that request focus reports still receive a blur and a focus event.
    const focusReports = async (mode, title) => {
      shells[0].peer.send(JSON.stringify({ method: "web/terminal/output", params: {
        data: Buffer.from("\x1b[?1004" + mode + "\x1b]2;" + title + "\x07").toString("base64"),
      } }));
      await expect(options.nth(0)).toContainText(title);
    };
    await focusReports("h", "Focus reports");
    const beforeFocus = shells[0].input.join("").length;
    await tabs.selectOption(second); await tabs.selectOption("1");
    await expect.poll(() => shells[0].input.join("").slice(beforeFocus)).toBe("\x1b[O\x1b[I");
    await focusReports("l", "First shell");
    shells[0].peer.send(JSON.stringify({ method: "web/terminal/exit", params: { exitCode: 7 } }));
    await expect(panel.locator("#terminal-status")).toContainText("code 7");
    await input.press(toggle);
    await expect(panel).toBeHidden(); await expect(composer).toBeFocused();
    await expect(composer).toHaveValue("Keep this draft");
    await composer.press(shortcut);
    await expect(rows).toContainText("Shell 3 ready"); await expect(options).toHaveCount(3);
    await expect(options.nth(0)).toHaveText(/closed/);
    await input.press(toggle); await composer.press(toggle);
    await expect(rows).toContainText("Shell 3 ready"); await expect(options).toHaveCount(3);

    await hit(panel.getByRole("button", { name: "Rename terminal" }));
    const nameDialog = page.getByRole("dialog", { name: "Rename terminal" });
    await nameDialog.getByRole("textbox").press(shortcut);
    await expect(nameDialog).toBeVisible(); await expect(options).toHaveCount(3);
    await hit(nameDialog.getByRole("button", { name: "Cancel" }));

    const passThrough = await composer.evaluate(el => [
      { isComposing: true }, { keyCode: 229 }, { key: "Dead" }, { altKey: true },
      { metaKey: true }, { ctrlKey: false }, { key: "~", code: "KeyN" },
    ].map(change => el.dispatchEvent(new KeyboardEvent("keydown", {
      key: "~", code: "Backquote", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true, ...change,
    }))));
    assert(passThrough.every(Boolean)); await expect(options).toHaveCount(3);
    await composer.evaluate(el => el.dispatchEvent(new KeyboardEvent("keydown", {
      key: "~", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
    })));
    await expect(rows).toContainText("Shell 4 ready");

    await hit(panel.getByRole("button", { name: "Hide terminal panel" }));
    const submit = async command => {
      await composer.fill(command);
      if (touch) await page.locator("#send").tap(); else await composer.press("Enter");
    };
    await submit("/terminal new extra");
    await expect(page.locator("#notice")).toContainText("/terminal new");
    await expect(composer).toHaveValue("/terminal new extra"); await expect(panel).toBeHidden();
    await hit(page.locator("#notice button"));
    await submit("/terminal NEW");
    await expect(rows).toContainText("Shell 5 ready"); await expect(options).toHaveCount(5);
    await expect(composer).toHaveValue(""); await expect(input).toBeFocused();
    await input.press(toggle); await submit("/terminal");
    await expect(rows).toContainText("Shell 5 ready"); await expect(options).toHaveCount(5);
    await hit(plus); await expect(rows).toContainText("Shell 6 ready");
    assert.deepEqual(shells.map(s => s.input.join("").replace(/\x1b\[[IO]/g, "")), [originalInput, "b", "", "", "", ""]);

    await page.goto(origin + "/?view=file&thread=" + thread + "#token=test");
    await expect(page.locator("#toggle-workspace-terminal")).toBeDisabled();
    await page.keyboard.press(shortcut);
    await expect(page.locator("#workspace-terminal")).toBeHidden();
    assert.equal(shells.length, 6);
    assert.deepEqual(turns, []); assert.deepEqual(errors, []);
  } finally { releaseModule(); await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false, true]) await verify(browser, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
