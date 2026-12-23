const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1280, height: 820 },
    isMobile: touch,
    hasTouch: touch,
  });
  const peers = [];
  const violations = [];
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.exposeFunction("recordPolicyViolation", (directive) =>
    violations.push(directive),
  );
  await page.addInitScript(() =>
    document.addEventListener("securitypolicyviolation", (event) =>
      window.recordPolicyViolation(event.effectiveDirective),
    ),
  );
  const activate = (button) => (touch ? button.tap() : button.click());
  const panel = page.getByRole("region", { name: "Terminal", exact: true });
  const tabs = panel.getByRole("combobox", { name: "Active terminal" });
  const renameButton = panel.getByRole("button", { name: "Rename terminal" });
  const nameDialog = page.getByRole("dialog", { name: "Rename terminal" });
  const active = page.locator(".terminal-screen:not([hidden])");
  const input = () => active.locator(".xterm-helper-textarea");
  const output = (terminal, text) =>
    terminal.peer.send(
      JSON.stringify({
        method: "web/terminal/output",
        params: { data: Buffer.from(text).toString("base64") },
      }),
    );
  async function editName(value, save = true) {
    if (touch) await activate(renameButton);
    else await tabs.press("F2");
    const field = nameDialog.getByRole("textbox", { name: "Name", exact: true });
    await expect(field).toBeFocused();
    await field.fill(value);
    if (touch) await activate(nameDialog.getByRole("button", { name: save ? "Save" : "Cancel" }));
    else await field.press(save ? "Enter" : "Escape");
    await expect(nameDialog).toBeHidden();
    if (!touch) await expect(tabs).toBeFocused();
  }
  try {
    const threadId = "00000000-0000-4000-8000-000000000001";
    await fixture([threadId], ({ peer, id, method, params }) => {
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "web/terminal/open") {
        const terminal = { peer, sizes: [params], writes: [], closed: false };
        peers.push(terminal);
        peer.onClose(() => {
          terminal.closed = true;
        });
        reply({ shell: "sh", cwd: "/project" });
        output(terminal, "\x1b[32mReady ✓\x1b[0m\r\n");
      } else if (method === "web/terminal/write") {
        const terminal = peers.find((item) => item.peer === peer);
        terminal.writes.push(Buffer.from(params.data, "base64"));
        reply({});
      } else if (method === "web/terminal/resize") {
        peers.find((item) => item.peer === peer).sizes.push(params);
        reply({});
      } else return false;
      return true;
    })(page);
    const html = await fs.readFile(
      path.resolve(__dirname, "../../src/agents_web/index.html"),
      "utf8",
    );
    await page.route(origin + "/", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: html,
        headers: {
          "Content-Security-Policy":
            "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' ws://127.0.0.1:3001",
        },
      }),
    );
    const requests = [];
    page.on("request", request => requests.push(new URL(request.url()).pathname));
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    assert.equal(peers.length, 0);
    assert(!requests.some(path => /\/(workspace-terminal|xterm(?:-fit|-search)?)\.js$/.test(path)));
    const launch = page.getByRole("button", {
      name: "Toggle workspace terminal",
    });
    if (touch) await activate(launch);
    else await page.keyboard.press("Control+Backquote");
    await expect(panel).toBeVisible();
    await expect(active.locator(".xterm-rows")).toContainText("Ready ✓");
    assert.equal(requests.filter(path => path.endsWith("/workspace-terminal.js")).length, 1);
    const first = peers[0];
    assert(first.sizes[0].rows > 0 && first.sizes[0].cols > 0);
    await input().focus();
    await page.keyboard.insertText("echo λ");
    await page.keyboard.press("Enter");
    if (touch)
      await activate(panel.getByRole("button", { name: "Interrupt command" }));
    else await page.keyboard.press("Control+c");
    await input().press("Control+k");
    await expect
      .poll(() => Buffer.concat(first.writes).toString())
      .toBe("echo λ\r\x03\x0b");
    await expect(page.locator("#navigator")).not.toBeVisible();
    await input().press("F2");
    await expect.poll(() => Buffer.concat(first.writes).toString().endsWith("\x1bOQ")).toBe(true);
    await expect(nameDialog).toBeHidden();
    if (touch) {
      await activate(panel.getByRole("button", { name: "Control modifier" }));
      await page.keyboard.insertText("d");
      await expect.poll(() => Buffer.concat(first.writes).at(-1)).toBe(4);
      await expect(
        panel.getByRole("button", { name: "Control modifier" }),
      ).toHaveAttribute("aria-pressed", "false");
      output(first, "\x1b[?1happlication cursor keys\r\n");
      await expect(active.locator(".xterm-rows")).toContainText(
        "application cursor keys",
      );
      await activate(panel.getByRole("button", { name: "Up arrow" }));
      await expect
        .poll(() => Buffer.concat(first.writes).toString().endsWith("\x1bOA"))
        .toBe(true);
    }
    const paste = "λ🙂".repeat(14000);
    await input().evaluate((textarea, text) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      textarea.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData,
          bubbles: true,
          cancelable: true,
        }),
      );
    }, paste);
    await expect
      .poll(() => Buffer.concat(first.writes).toString().endsWith(paste))
      .toBe(true);
    assert(first.writes.every((chunk) => chunk.length <= 8192));
    const dimensionRule = active.locator(".xterm-rows").evaluate(rows => {
      const cell = rows.querySelector("span");
      for (const sheet of document.adoptedStyleSheets) {
        const rule = sheet.cssRules[0];
        if (sheet.cssRules.length === 1 && rule?.style?.verticalAlign === "top" && cell.matches(rule.selectorText)) {
          window.terminalCellRule = rule;
          return true;
        }
      }
      return false;
    });
    assert(await dimensionRule);
    const previousRows = first.sizes.at(-1).rows;
    await panel.getByRole("separator").press("ArrowUp");
    await expect
      .poll(() => first.sizes.at(-1).rows)
      .toBeGreaterThan(previousRows);
    assert(await page.evaluate(() => window.terminalCellRule.parentStyleSheet?.cssRules[0] === window.terminalCellRule),
      "Resizing retains the terminal’s unchanged cell rule");
    await activate(panel.getByRole("button", { name: "Hide terminal panel" }));
    await expect(panel).toBeHidden();
    assert.equal(first.closed, false);
    output(first, "While hidden\r\n");
    await activate(launch);
    await expect(active.locator(".xterm-rows")).toContainText("While hidden");
    assert.equal(peers.length, 1);
    await activate(panel.getByRole("button", { name: "New terminal" }));
    await expect.poll(() => peers.length).toBe(2);
    const second = peers[1];
    await expect(active.locator(".xterm-rows")).toContainText("Ready ✓");
    await expect(active.locator(".xterm-rows")).not.toContainText(
      "While hidden",
    );
    const firstOption = tabs.locator('option[value="1"]');
    const secondOption = tabs.locator('option[value="2"]');
    output(first, "\x1b]2;<b>Build</b>\u202ereport\x07");
    output(second, "\x1b]0;Test output\x07");
    await expect(firstOption).toHaveText("<b>Build</b> report · 1");
    await expect(firstOption.locator("b")).toHaveCount(0);
    await expect(secondOption).toHaveText("Test output · 2");
    await expect(tabs).toHaveValue("2");
    const writesBeforeRename = second.writes.length;
    await editName("  Release   checks  ");
    await expect(secondOption).toHaveText("Release checks · 2");
    output(second, "\x1b]2;Next task\x07new title arrived\r\n");
    await expect(active.locator(".xterm-rows")).toContainText("new title arrived");
    await editName("Discard me", false);
    await expect(secondOption).toHaveText("Release checks · 2");
    await editName("");
    await expect(secondOption).toHaveText("Next task · 2");
    output(second, "\x1b]2;\x07");
    await expect(secondOption).toHaveText("2 · sh");
    output(second, "\x1b]2;" + "🧪".repeat(100) + "\x07");
    await expect(secondOption).toHaveText("🧪".repeat(80) + " · 2");
    const toolbar = panel.locator(".terminal-toolbar");
    assert(await toolbar.evaluate(bar => bar.scrollWidth <= bar.clientWidth + 1));
    if (touch) {
      const targets = await toolbar.locator("button:not([hidden]), select").evaluateAll(controls =>
        controls.map(control => control.getBoundingClientRect().toJSON()),
      );
      assert(targets.every(target => target.width >= 44 && target.height >= 44));
    }
    await editName("Release checks");
    assert.equal(second.writes.length, writesBeforeRename);
    await tabs.selectOption("1");
    await expect(active.locator(".xterm-rows")).toContainText("While hidden");
    await activate(
      panel.getByRole("button", { name: "Close terminal", exact: true }),
    );
    await expect.poll(() => first.closed).toBe(true);
    assert.equal(second.closed, false);
    second.peer.send(
      JSON.stringify({ method: "web/terminal/exit", params: { exitCode: 0 } }),
    );
    await expect(panel.getByRole("status")).toHaveText(
      "Shell exited with code 0.",
    );
    await expect(secondOption).toHaveText("Release checks · 2 (closed)");
    await editName("Completed run");
    await expect(secondOption).toHaveText("Completed run · 2 (closed)");
    await activate(
      panel.getByRole("button", { name: "Close terminal", exact: true }),
    );
    await expect(panel).toBeHidden();
    await page.locator(".session-row").first().click();
    const composer = page.locator("#message");
    await composer.fill("/terminal");
    await composer.press("Enter");
    await expect(active.locator(".xterm-rows")).toContainText("Ready ✓");
    await activate(panel.getByRole("button", { name: "Hide terminal panel" }));
    await activate(
      page.getByRole("button", { name: "Session actions", exact: true }),
    );
    await activate(
      page.getByRole("menuitem", { name: "Terminal", exact: true }),
    );
    await expect(panel).toBeVisible();
    assert.equal(peers.length, 3);
    peers[2].peer.close();
    await expect(panel.getByRole("status")).toContainText(
      "Terminal disconnected",
    );
    await activate(panel.getByRole("button", { name: "New terminal" }));
    await expect(active.locator(".xterm-rows")).toContainText("Ready ✓");
    assert.equal(peers[3].writes.length, 0);
    // A touch fling can suppress an immediately following synthetic tap.
    if (!touch || browser.browserType().name() === "chromium") {
      const divider = await panel.getByRole("separator").boundingBox();
      const x = divider.x + divider.width / 2,
        y = divider.y + divider.height / 2;
      const previousHeight = (await panel.boundingBox()).height;
      if (touch) {
        const gesture = await page.context().newCDPSession(page);
        try {
          await gesture.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [{ x, y }],
          });
          await gesture.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{ x, y: y - 48 }],
          });
          await gesture.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
          });
        } finally {
          await gesture.detach();
        }
      } else {
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x, y - 48, { steps: 3 });
        await page.mouse.up();
      }
      await expect
        .poll(async () => (await panel.boundingBox()).height)
        .toBeGreaterThan(previousHeight + 30);
    }
    // An immediately preceding touch drag can suppress a synthetic tap.
    await renameButton.press("Enter");
    await expect(nameDialog).toBeVisible();
    peers[3].peer.send(
      JSON.stringify({ method: "web/terminal/accountChanged" }),
    );
    await expect(nameDialog).toBeHidden();
    await expect(panel).toBeHidden();
    await expect(page.locator(".terminal-screen")).toHaveCount(0);
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
      0,
    );
    assert.deepEqual(violations, []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) await check(browser, touch);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
