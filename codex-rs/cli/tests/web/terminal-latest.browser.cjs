const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, viewport, touch) {
  const page = await browser.newPage({ viewport, hasTouch: touch, isMobile: touch });
  const thread = "00000000-0000-4000-8000-000000000001";
  const shells = [];
  let turnRequests = 0;
  const output = (shell, text) => shell.peer.send(JSON.stringify({
    method: "web/terminal/output", params: { data: Buffer.from(text).toString("base64") },
  }));
  try {
    await fixture([thread], ({ peer, id, method, params }) => {
      if (["turn/start", "turn/steer", "thread/queue/add", "turn/interrupt"].includes(method)) turnRequests++;
      if (method === "thread/resume" || method === "thread/read") {
        peer.send(JSON.stringify({ id, result: {
          thread: { id: thread, name: "Running session", cwd: "/project", status: { type: "active", activeFlags: [] }, canAcceptDirectInput: true },
          initialTurnsPage: { data: [{ id: "running", status: "inProgress", items: [] }], nextCursor: null },
        } }));
        return true;
      }
      if (method === "web/terminal/open") {
        const shell = { peer, writes: [] };
        shells.push(shell);
        peer.send(JSON.stringify({ id, result: { shell: "sh", cwd: "/project" } }));
        const number = shells.length;
        output(shell, Array.from({ length: 180 }, (_, i) => `Log ${number} line ${i + 1}\r\n`).join("") + `Tail of shell ${number}`);
        return true;
      }
      if (method === "web/terminal/write")
        shells.find(s => s.peer === peer).writes.push(Buffer.from(params.data, "base64").toString());
      else if (method !== "web/terminal/resize") return false;
      peer.send(JSON.stringify({ id, result: {} }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const hit = el => touch ? el.tap() : el.click();
    const panel = page.locator("#workspace-terminal"), tabs = panel.locator("#terminal-tabs");
    const find = panel.locator("#terminal-find"), query = panel.getByRole("searchbox");
    const pane = n => panel.locator("#terminal-pane-" + n);
    const rows = n => pane(n).locator(".xterm-rows");
    const field = n => pane(n).locator(".xterm-helper-textarea");
    const latest = n => panel.locator(`.terminal-latest[aria-controls="terminal-pane-${n}-output"]`);
    const caption = n => pane(n).locator(".terminal-pane-name");
    const settle = () => page.evaluate(async () => {
      for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
    });
    const earlier = async (n, line, keepFind = false, pasteOnOpen = false) => {
      const text = `Log ${n} line ${line}`;
      const toggle = panel.locator("#terminal-find-toggle");
      if (pasteOnOpen) {
        // Paste into Find before the resized scrollbar has painted.
        await toggle.evaluate((button, value) => {
          button.addEventListener("click", () => queueMicrotask(() => {
            const input = document.querySelector("#terminal-find input");
            input.value = value;
            input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: value }));
          }), { once: true });
        }, text);
        await hit(toggle);
      } else {
        if (await find.isHidden()) await hit(toggle);
        await query.fill(text);
      }
      await expect(panel.locator("#terminal-find-count")).toHaveText("1 of 1");
      await expect(rows(n)).toContainText(text);
      if (!keepFind) await query.press("Escape");
      await expect(latest(n)).toBeVisible();
    };

    await hit(page.locator(".session-row").first());
    const composer = page.locator("#message");
    await composer.press("Control+Backquote");
    await expect(rows(1)).toContainText("Tail of shell 1");
    await expect(latest(1)).toBeHidden();
    await earlier(1, 41, true);
    const toolbar = panel.locator(".terminal-toolbar");
    await expect((await toolbar.isVisible() ? toolbar : find).locator(".terminal-latest")).toBeVisible();
    if (viewport.width === 568) {
      await query.fill("Log 1 line");
      await expect(panel.locator("#terminal-find-count")).toContainText("of 180");
      assert((await query.boundingBox()).width >= 60, "The landscape search field leaves room for typing");
      await earlier(1, 41, true);
    }
    await latest(1).press("Enter");
    await expect(rows(1)).toContainText("Tail of shell 1");
    await expect(latest(1)).toBeHidden();
    await expect(query).toBeFocused();
    await expect(query).toHaveValue("Log 1 line 41");
    output(shells[0], "\r\nFollowing first shell");
    await expect(rows(1)).toContainText("Following first shell");
    await earlier(1, 52);
    await expect(panel.locator(".terminal-toolbar .terminal-latest")).toBeVisible();
    await latest(1).focus();
    await latest(1).dispatchEvent("keyup", { key: "Enter" });
    await expect(latest(1)).toBeVisible();
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await expect(latest(1)).toBeFocused();
    await page.keyboard.up("Enter");
    await expect(rows(1)).toContainText("Following first shell");
    await expect(field(1)).toBeFocused();
    assert.deepEqual(shells[0].writes, []);
    await earlier(1, 53, false, true);
    await hit(panel.locator("#terminal-split"));
    await expect(rows(2)).toContainText("Tail of shell 2");
    await expect(tabs).toHaveValue("2");
    await expect(pane(1).locator(".terminal-latest")).toBeVisible();
    await expect(latest(2)).toBeHidden();

    await field(2).focus();
    await page.keyboard.insertText("unfinished");
    await earlier(2, 64, true);
    const anchor = rows(2).locator(":scope > div").first();
    const before = await anchor.textContent();
    const writes = shells.map(shell => shell.writes.join(""));
    await hit(latest(1));
    await expect(rows(1)).toContainText("Following first shell");
    await expect(latest(1)).toBeHidden();
    await expect(query).toBeFocused();
    await expect(tabs).toHaveValue("2");
    await expect(anchor).toHaveText(before);
    output(shells[0], "\r\nFirst shell finished");
    output(shells[1], "\r\nSecond shell kept running");
    await expect(rows(1)).toContainText("First shell finished");
    await expect(anchor).toHaveText(before);
    assert.deepEqual(shells.map(shell => shell.writes.join("")), writes);
    await query.press("Escape");

    await hit(caption(1));
    await earlier(1, 83);
    await latest(1).focus();
    await page.keyboard.down("Enter");
    output(shells[0], "\x1b[?1049h\x1b[2J\x1b[HFull screen program");
    await expect(rows(1)).toContainText("Full screen program");
    await expect(latest(1)).toBeHidden();
    await expect(tabs).toBeFocused();
    await page.keyboard.up("Enter");
    assert.deepEqual(shells.map(shell => shell.writes.join("")), writes);
    output(shells[0], "\x1b[?1049l");
    await earlier(1, 81);
    shells[0].peer.send(JSON.stringify({ method: "web/terminal/exit", params: { exitCode: 7 } }));
    await expect(latest(1)).toHaveAccessibleName(/Jump to latest output.*closed/);
    await hit(caption(2));
    await latest(1).press("Enter");
    await expect(latest(1)).toBeHidden();
    await expect(caption(1)).toBeFocused();
    await expect(tabs).toHaveValue("2");
    await expect(rows(1)).toContainText("First shell finished");

    await hit(panel.locator("#terminal-split"));
    await expect(panel.locator(".terminal-toolbar .terminal-latest")).toBeVisible();
    await hit(panel.locator("#terminal-hide"));
    await composer.fill("/terminal latest");
    await expect(page.locator("#send-label")).toHaveText("Steer");
    await hit(page.locator("#send"));
    await expect(field(2)).toBeFocused();
    await expect(rows(2)).toContainText("Second shell kept running");
    await expect(latest(2)).toBeHidden();
    await expect(composer).toHaveValue("");
    await settle();
    await page.keyboard.insertText(" command");
    await expect.poll(() => shells[1].writes.join("")).toBe("unfinished command");
    assert.equal(shells[0].writes.join(""), "");
    assert.equal(shells.length, 2);
    assert.equal(turnRequests, 0);
    shells[1].peer.send(JSON.stringify({ method: "web/terminal/accountChanged", params: {} }));
    await expect(panel).toBeHidden();
    await expect(panel.locator(".terminal-latest")).toHaveCount(0);
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const [width, height, touch] of [[1280, 800, false], [390, 780, true], [740, 360, true], [568, 320, true], [320, 400, true]])
      await check(browser, { width, height }, touch);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
