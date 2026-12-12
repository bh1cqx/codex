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
  const active = page.locator(".terminal-screen:not([hidden])");
  const input = () => active.locator(".xterm-helper-textarea");
  const output = (terminal, text) =>
    terminal.peer.send(
      JSON.stringify({
        method: "web/terminal/output",
        params: { data: Buffer.from(text).toString("base64") },
      }),
    );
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
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    assert.equal(peers.length, 0);
    const launch = page.getByRole("button", {
      name: "Toggle workspace terminal",
    });
    if (touch) await activate(launch);
    else await page.keyboard.press("Control+Backquote");
    await expect(panel).toBeVisible();
    await expect(active.locator(".xterm-rows")).toContainText("Ready ✓");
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
    const previousRows = first.sizes.at(-1).rows;
    await panel.getByRole("separator").press("ArrowUp");
    await expect
      .poll(() => first.sizes.at(-1).rows)
      .toBeGreaterThan(previousRows);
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
    await panel
      .getByRole("combobox", { name: "Active terminal" })
      .selectOption("1");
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
    peers[3].peer.send(
      JSON.stringify({ method: "web/terminal/accountChanged" }),
    );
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
