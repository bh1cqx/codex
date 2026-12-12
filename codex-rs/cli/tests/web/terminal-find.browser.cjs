const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1280, height: 740 },
    isMobile: touch,
    hasTouch: touch,
  });
  const consoles = [],
    shells = [],
    writes = [],
    faults = [];
  const termText = "Build.[x]界";
  const output = (peer, text) =>
    peer.send(
      JSON.stringify({
        method: "web/terminal/output",
        params: { data: Buffer.from(text).toString("base64") },
      }),
    );
  const hit = (control) => (touch ? control.tap() : control.click());
  try {
    page.on("pageerror", (error) => faults.push(error.message));
    await page.exposeFunction("recordViolation", (rule) => faults.push(rule));
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (event) =>
        window.recordViolation(event.effectiveDirective),
      );
    });
    await fixture(
      ["00000000-0000-4000-8000-000000000001"],
      ({ peer, id, method, params }) => {
        const reply = (result) => peer.send(JSON.stringify({ id, result }));
        if (method === "initialize") consoles.push(peer);
        if (method === "web/terminal/open") {
          shells.push(peer);
          reply({ shell: "sh", cwd: "/project" });
          if (shells.length === 1) {
            const lines = Array.from({ length: 150 }, (_, i) => "Line " + i);
            lines[1] = "Earlier " + termText;
            lines[25] = "x".repeat(params.cols - 3) + "wrapped-match";
            lines[120] = "Later " + termText.toUpperCase();
            output(peer, lines.join("\r\n") + "\r\nAt the prompt");
          } else output(peer, "Second shell\r\n");
        } else if (method === "web/terminal/write") {
          writes.push(Buffer.from(params.data, "base64").toString());
          reply({});
        } else if (method === "web/terminal/resize") reply({});
        else return false;
        return true;
      },
    )(page);
    const html = await fs.readFile(
      path.resolve(__dirname, "../../src/agents_web/index.html"),
      "utf8",
    );
    await page.route(origin + "/", (route) =>
      route.fulfill({
        body: html,
        contentType: "text/html",
        headers: {
          "Content-Security-Policy":
            "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' ws://127.0.0.1:3001",
        },
      }),
    );
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await hit(page.getByRole("button", { name: "Toggle workspace terminal" }));
    const terminal = page.locator("#workspace-terminal");
    const active = terminal.locator(".terminal-screen:not([hidden])");
    const rows = active.locator(".xterm-rows");
    const input = active.locator(".xterm-helper-textarea");
    const find = terminal.getByRole("search", { name: "Find in terminal" });
    const query = find.getByRole("searchbox");
    const count = find.getByRole("status");
    const toggle = terminal.getByRole("button", {
      name: "Find in terminal",
      exact: true,
    });
    const next = find.getByRole("button", { name: "Next match" });
    const prev = find.getByRole("button", { name: "Previous match" });
    await expect(rows).toContainText("At the prompt");
    await expect(rows).not.toContainText("Earlier");
    await input.press("Control+f");
    await expect.poll(() => writes.join("")).toBe("\x06");
    if (touch) await hit(toggle);
    else await input.press("Control+Shift+f");
    await expect(query).toBeFocused();
    await expect(next).toBeDisabled();
    await query.fill(termText);
    await expect(count).toHaveText("1 of 2");
    await expect(rows).toContainText("Earlier");
    await page.setViewportSize({ width: touch ? 320 : 1280, height: 520 });
    await expect
      .poll(() => rows.locator(":scope > div").count())
      .toBeGreaterThan(1);
    if (touch)
      await expect(terminal.locator("#terminal-touch-keys")).toBeHidden();
    output(shells[0], "\r\nNewest " + termText + "\r\n");
    await expect(count).toHaveText("1 of 3");
    await expect(rows).toContainText("Earlier");
    if (touch) await hit(next);
    else await query.press("Enter");
    await expect(count).toHaveText("2 of 3");
    await expect(rows).toContainText("Later");
    await page.setViewportSize({ width: touch ? 300 : 880, height: 520 });
    output(shells[0], "\r\nFourth " + termText + "\r\n");
    await expect(count).toHaveText("2 of 4");
    await expect(rows).toContainText("Later");
    if (touch) await hit(prev);
    else await query.press("Shift+Enter");
    await expect(count).toHaveText("1 of 4");
    await query.fill("wrapped-match");
    await expect(count).toHaveText("1 of 1");
    await query.fill("Live result");
    await expect(count).toHaveText("No matches");
    await expect(prev).toBeDisabled();
    output(shells[0], "\r\nLive result\r\n");
    await expect(count).toHaveText("1 of 1");

    consoles[0].close();
    await expect.poll(() => consoles.length, { timeout: 8000 }).toBe(2);
    await expect(query).toHaveValue("Live result");
    assert.equal(shells.length, 1);
    shells[0].close();
    await expect(terminal.locator("#terminal-status")).toContainText(
      "disconnected",
    );
    await query.fill(termText);
    await expect(count).toContainText("of 4");
    await hit(next);
    await expect(rows).toContainText(/Earlier|Later|Newest|Fourth/);
    assert.deepEqual(writes, ["\x06"]);
    if (touch) {
      assert((await query.boundingBox()).height >= 44);
      for (const button of [
        prev,
        next,
        find.getByRole("button", { name: "Close terminal search" }),
      ]) {
        const box = await button.boundingBox();
        assert(box.width >= 44 && box.height >= 44 && box.x + box.width <= 300);
      }
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth),
        300,
      );
    }
    await query.press("Escape");
    await expect(find).toBeHidden();
    await expect(input).toBeFocused();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await hit(toggle);
    await query.fill(termText);
    await expect(count).toContainText("of 4");
    await hit(terminal.getByRole("button", { name: "New terminal" }));
    await expect(rows).toContainText("Second shell");
    await expect(find).toBeHidden();
    if (touch) await hit(toggle);
    else await input.press("Meta+f");
    await expect(query).toHaveValue("");
    await query.fill(termText);
    await expect(count).toHaveText("No matches");
    output(shells[1], "\x1b[?1049h\x1b[HEditor buffer\r\n");
    await expect(rows).toContainText("Editor buffer");
    await query.fill("Editor buffer");
    await expect(count).toHaveText(/1 of 1|1 match/);
    output(shells[1], "\x1b[?1049l");
    await expect(rows).toContainText("Second shell");
    await expect(count).toHaveText("No matches");
    output(shells[1], "\r\nLoading\r");
    await query.fill("Loading");
    await expect(count).toHaveText("1 of 1");
    output(shells[1], "Updated\r");
    await expect(count).toHaveText("No matches");
    await query.fill("Repeated hit");
    output(shells[1], "\r\n" + "Repeated hit\r\n".repeat(1002));
    await expect(count).toContainText("1000+");
    await expect(next).toBeEnabled();
    shells[1].send(JSON.stringify({ method: "web/terminal/accountChanged" }));
    await expect(terminal).toBeHidden();
    await expect(terminal.locator(".terminal-screen")).toHaveCount(0);
    assert.deepEqual(writes, ["\x06"]);
    assert.deepEqual(faults, []);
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
