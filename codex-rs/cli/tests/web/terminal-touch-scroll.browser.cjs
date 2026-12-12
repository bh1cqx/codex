const assert = require("node:assert/strict");
const { chromium, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function swipe(device, box, down) {
  const x = box.x + box.width / 2;
  const distance = Math.min(96, box.height - 20);
  const start = box.y + 10 + (down ? 0 : distance);
  const point = (y) => [{ x, y }];
  await device.send("Input.dispatchTouchEvent", {
    type: "touchStart", touchPoints: point(start),
  });
  for (let step = 1; step <= 8; step++) {
    const y = start + (down ? 1 : -1) * distance * step / 8;
    await device.send("Input.dispatchTouchEvent", {
      type: "touchMove", touchPoints: point(y),
    });
  }
  await device.send("Input.dispatchTouchEvent", {
    type: "touchEnd", touchPoints: [],
  });
}

// Check which moves the terminal claims without engaging the browser's pinch or selection UI.
function consumed(screen, dx = 0, dy = 64, fingers = 1) {
  return screen.evaluate((element, { dx, dy, fingers }) => {
    function send(type, x, y, count) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const touches = Array.from({ length: count }, (_, i) => ({
        identifier: i, clientX: x + i * 30, clientY: y,
      }));
      Object.defineProperty(event, "touches", { value: touches });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    }
    const bounds = element.getBoundingClientRect();
    const x = bounds.left + 20, y = bounds.top + 8;
    send("touchstart", x, y, fingers);
    const prevented = send("touchmove", x + dx, y + dy, fingers);
    send("touchend", 0, 0, 0);
    return prevented;
  }, { dx, dy, fingers });
}

(async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      hasTouch: true, isMobile: true, viewport: { width: 320, height: 780 },
    });
    let shell;
    const writes = [];
    const notify = (method, params) => shell.send(JSON.stringify({ method, params }));
    const output = (s) => notify("web/terminal/output", {
      data: Buffer.from(s).toString("base64"),
    });
    await fixture(["00000000-0000-4000-8000-000000000001"], ({ id, method, params, peer }) => {
      if (method === "web/terminal/open") {
        shell = peer;
        peer.send(JSON.stringify({ id, result: { shell: "sh", cwd: "/project" } }));
        output(Array.from({ length: 100 }, (_, i) => `History ${i}\r\n`).join("") + "End of history");
        return true;
      }
      if (method === "web/terminal/write") writes.push(params);
      if (method !== "web/terminal/write" && method !== "web/terminal/resize") return false;
      peer.send(JSON.stringify({ id, result: {} }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await page.getByRole("button", { name: "Toggle workspace terminal" }).tap();
    const panel = page.locator("#workspace-terminal");
    const screen = panel.locator(".xterm-screen");
    const rows = screen.locator(".xterm-rows");
    const top = rows.locator(":scope > div").first();
    await expect(rows).toContainText("End of history");
    const tailTop = await top.innerText();
    assert.match(tailTop, /History \d+/);
    const device = await page.context().newCDPSession(page);
    const box = await rows.boundingBox();
    await swipe(device, box, true);
    await expect(rows).not.toContainText("End of history");
    const historyTop = await top.innerText();
    assert(Number(historyTop.match(/History (\d+)/)[1]) < Number(tailTop.match(/History (\d+)/)[1]));
    await swipe(device, box, false);
    await expect(top).toHaveText(tailTop);
    await expect(rows).toContainText("End of history");
    assert.equal(writes.length, 0);

    assert.equal(await consumed(screen, 3, 4), false);
    assert.equal(await consumed(screen, 80, 24), false);
    assert.equal(await consumed(screen, 0, 64, 2), false);
    await expect(top).toHaveText(tailTop);

    await top.evaluate((row) => {
      const range = document.createRange();
      range.selectNodeContents(row);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    });
    assert.equal(await page.evaluate(() => getSelection().isCollapsed), false);
    assert.equal(await consumed(screen), false);
    await page.evaluate(() => getSelection().removeAllRanges());

    output("\x1b[?1000h\x1b]2;Mouse input\x07");
    await expect(panel.locator("#terminal-tabs option:checked")).toContainText("Mouse input");
    assert.equal(await consumed(screen), false);
    output("\x1b[?1000l\x1b[?1049hAlternate screen");
    await expect(rows).toContainText("Alternate screen");
    assert.equal(await consumed(screen), false);
    output("\x1b[?1049l");
    await expect(rows).toContainText("End of history");
    notify("web/terminal/exit", { exitCode: 0 });
    await expect(panel.getByRole("status")).toContainText("exited with code 0");
    await swipe(device, await rows.boundingBox(), true);
    await expect(rows).not.toContainText("End of history");

    await panel.getByRole("button", { name: "Find in terminal" }).tap();
    await panel.getByRole("searchbox").fill("History 50");
    await expect(panel.locator("#terminal-find-count")).toHaveText("1 of 1");
    await expect(rows).toContainText("History 50");
    const matchTop = await top.innerText();
    await swipe(device, await rows.boundingBox(), true);
    await expect(top).not.toHaveText(matchTop);
    await expect(panel.locator("#terminal-find-count")).toHaveText("1 of 1");
    assert.equal(writes.length, 0);
    await device.detach();
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
