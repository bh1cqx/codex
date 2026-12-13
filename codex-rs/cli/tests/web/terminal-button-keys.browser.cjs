const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function repeatAfterFocus(page, key, destination) {
  await page.keyboard.down(key);
  await expect(destination).toBeFocused();
  await page.keyboard.down(key);
  await page.keyboard.down(key);
  await page.keyboard.up(key);
}

async function verify(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1280, height: 780 }, isMobile: touch, hasTouch: touch,
  });
  const shells = [], turns = [];
  const panel = page.locator("#workspace-terminal"), menu = page.locator("#thread-actions");
  const field = n => panel.locator("#terminal-pane-" + n + " .xterm-helper-textarea");
  const tab = panel.locator("#terminal-tabs"), options = tab.locator("option");
  const split = panel.locator("#terminal-split"), close = panel.locator("#terminal-kill");
  const find = panel.locator("#terminal-find-toggle"), query = panel.getByRole("searchbox");
  const draft = page.locator("#message");
  const hit = button => touch ? button.tap() : button.click();
  const writes = () => shells.map(shell => shell.writes.join(""));
  async function hold(button) {
    await button.focus();
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await expect(button).toBeFocused();
    await page.keyboard.up("Enter");
  }
  async function openMenuTerminal() {
    await hit(menu);
    await hold(page.getByRole("menuitem", { name: "Terminal", exact: true }));
  }
  try {
    await fixture(["00000000-0000-4000-8000-000000000001"], ({ peer, id, method, params }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "web/terminal/open") {
        shells.push({ peer, writes: [] });
        reply({ cwd: "/project", shell: "sh" });
      } else if (method === "web/terminal/write") {
        shells.find(shell => shell.peer === peer).writes.push(Buffer.from(params.data, "base64").toString());
        reply({});
      } else if (method === "web/terminal/resize") reply({});
      else {
        if (["turn/start", "turn/steer", "thread/queue/add"].includes(method)) turns.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await hit(page.locator(".session-row").first());
    await draft.fill("Unsent message");
    await openMenuTerminal();
    await expect(field(1)).toBeFocused();
    await page.keyboard.insertText("unfinished");
    await expect.poll(writes).toEqual(["unfinished"]);

    await hold(find);
    await expect(query).toBeFocused();
    await hold(panel.locator("#terminal-find-close"));
    await expect(field(1)).toBeFocused();
    await hold(find);
    await expect(query).toBeFocused();
    await hold(find);
    await expect(field(1)).toBeFocused();

    await hold(panel.locator("#terminal-new"));
    await expect(field(2)).toBeFocused();
    // Holding Enter inside a shell still sends each carriage return.
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await expect.poll(writes).toEqual(["unfinished", "\r\r"]);
    await hold(close);
    await expect(options).toHaveCount(1);
    await expect(field(1)).toBeFocused();

    await hold(split);
    await expect(field(3)).toBeFocused();
    await hold(panel.locator("#terminal-pane-1 .terminal-pane-name"));
    await expect(tab).toHaveValue("1");
    await expect(field(1)).toBeFocused();
    await hold(split);
    await expect(split).toHaveAttribute("aria-pressed", "false");
    await hold(split);
    await expect(split).toHaveAttribute("aria-pressed", "true");
    await expect(field(1)).toBeFocused();

    const touchTab = panel.locator('button[data-key="tab"]');
    if (touch) {
      await hold(touchTab);
      await expect(field(1)).toBeFocused();
    }
    const expected = [touch ? "unfinished\t" : "unfinished", "\r\r", ""];
    await expect.poll(writes).toEqual(expected);
    // A pane switch during the press cancels the original Close action.
    await close.focus();
    await page.keyboard.down("Enter");
    await tab.selectOption("3");
    await page.keyboard.up("Enter");
    await expect(field(3)).toBeFocused();
    await expect(options).toHaveCount(2);
    await close.press("Space");
    await expect(field(1)).toBeFocused();
    await expect(options).toHaveCount(1);

    await hold(panel.locator("#terminal-hide"));
    await expect(panel).toBeHidden();
    const launcher = page.locator("#toggle-workspace-terminal");
    if (await launcher.isVisible()) await hold(launcher);
    else await openMenuTerminal();
    await expect(field(1)).toBeFocused();
    await expect(draft).toHaveValue("Unsent message");
    assert.deepEqual(writes(), expected);

    for (const entry of ["composer", "send", "picker"]) {
      await field(1).press("Control+Backquote");
      await expect(panel).toBeHidden();
      await draft.fill("/terminal");
      const picker = page.locator("#composer-picker");
      if (entry === "picker") await expect(picker).toBeVisible();
      else if (await picker.isVisible()) await draft.press("Escape");
      if (entry === "send") await page.locator("#send").focus();
      const withControl = touch && entry === "composer";
      if (withControl) await page.keyboard.down("Control");
      await repeatAfterFocus(page, "Enter", field(1));
      if (withControl) await page.keyboard.up("Control");
      await expect(draft).toHaveValue("");
      await page.keyboard.press("x");
      expected[0] += "x";
      await expect.poll(writes).toEqual(expected);
    }

    await hit(find);
    await repeatAfterFocus(page, "Escape", field(1));
    await page.keyboard.press("Escape");
    expected[0] += "\x1b";
    await expect.poll(writes).toEqual(expected);

    await field(1).press("Control+Shift+Backquote");
    await expect(field(4)).toBeFocused();
    expected.push("");
    await tab.selectOption("1");
    await tab.focus();
    await repeatAfterFocus(page, "End", field(4));
    await page.keyboard.down("ArrowDown");
    await page.keyboard.down("ArrowDown");
    await page.keyboard.up("ArrowDown");
    expected[3] += "\x1b[B\x1b[B";
    await expect.poll(writes).toEqual(expected);

    // A printable key held in one shell must start a new press in the next.
    await tab.selectOption("1");
    await page.keyboard.down("z");
    await tab.selectOption("4");
    await expect(field(4)).toBeFocused();
    await page.keyboard.down("b");
    await page.keyboard.down("z");
    await page.keyboard.down("b");
    await page.keyboard.up("z");
    await page.keyboard.up("b");
    await page.keyboard.press("z");
    expected[0] += "z";
    expected[3] += "bbz";
    await expect.poll(writes).toEqual(expected);

    await page.keyboard.down("ArrowRight");
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await page.keyboard.down("ArrowRight");
    await page.keyboard.up("ArrowRight");
    await page.keyboard.press("ArrowRight");
    expected[3] += "\x1b[C\x1b[C";
    await expect.poll(writes).toEqual(expected);
    assert.deepEqual(turns, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false, true]) await verify(browser, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
