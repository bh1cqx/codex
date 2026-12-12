const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

function numberedLines(prefix, count) {
  return (
    Array.from({ length: count }, (_, i) => prefix + " " + i).join("\r\n") +
    "\r\n"
  );
}

async function check(browser, { touch, hidePanel, reading }) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1280, height: 760 },
    isMobile: touch,
    hasTouch: touch,
  });
  const shells = [];
  const hit = (control) => (touch ? control.tap() : control.click());
  const notify = (peer, method, params) =>
    peer.send(JSON.stringify({ method, params }));
  const output = (peer, text) =>
    notify(peer, "web/terminal/output", {
      data: Buffer.from(text).toString("base64"),
    });
  try {
    await fixture(
      ["00000000-0000-4000-8000-000000000001"],
      ({ id, method, params, peer }) => {
        if (method === "web/terminal/open") {
          if (touch) {
            assert(
              params.cols > 0 && params.cols < 80,
              "Fit the new shell to the 320px pane",
            );
          }
          shells.push(peer);
          peer.send(
            JSON.stringify({ id, result: { shell: "sh", cwd: "/project" } }),
          );
          output(peer, "Shell ready\r\n");
          return true;
        }
        if (
          method === "web/terminal/resize" ||
          method === "web/terminal/write"
        ) {
          peer.send(JSON.stringify({ id, result: {} }));
          return true;
        }
        return false;
      },
    )(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    const launch = page.getByRole("button", {
      name: "Toggle workspace terminal",
    });
    const panel = page.locator("#workspace-terminal");
    const tabs = page.locator("#terminal-tabs");
    const active = panel.locator(".terminal-screen:not([hidden])");
    const display = active.locator(".xterm-rows");
    const topLine = display.locator(":scope > div").first();
    await hit(launch);
    await expect(display).toContainText("Shell ready");
    const first = shells[0];
    let anchor;
    if (reading) {
      output(first, numberedLines("reading line", 70) + "End of history\r\n");
      await expect(display).toContainText("End of history");
      await active.locator(".xterm-helper-textarea").press("Shift+PageUp");
      await expect(display).not.toContainText("End of history");
      anchor = await topLine.textContent();
      assert.match(anchor, /reading line/);
    }
    if (hidePanel) {
      await hit(panel.getByRole("button", { name: "Hide terminal panel" }));
      await expect(panel).toBeHidden();
    } else {
      await hit(panel.getByRole("button", { name: "New terminal" }));
      await expect(tabs).toHaveValue("2");
      await expect(display).toContainText("Shell ready");
    }
    output(first, numberedLines("background line", 12) + "Final result\r\n");
    notify(first, "web/terminal/exit", { exitCode: 7 });
    await expect(tabs.locator('option[value="1"]')).toHaveText(
      "1 · sh (closed)",
    );
    if (hidePanel) await hit(launch);
    else await tabs.selectOption("1");
    await expect(panel.locator("#terminal-status")).toHaveText(
      "Shell exited with code 7.",
    );

    async function expectPosition() {
      // Inspect the viewport after the renderer has resumed and painted its resize.
      await page.evaluate(async () => {
        for (let i = 0; i < 3; i++)
          await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      if (reading) await expect(topLine).toHaveText(anchor);
      else await expect(display).toContainText("Final result");
    }
    await expectPosition();
    if (!hidePanel) {
      await tabs.evaluate((select) => {
        for (const value of ["2", "1"]) {
          select.value = value;
          select.dispatchEvent(new Event("change", { bubbles: true }));
        }
      });
      await expectPosition();
    }
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) {
      for (const hidePanel of [false, true]) {
        for (const reading of [false, true])
          await check(browser, { touch, hidePanel, reading });
      }
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
