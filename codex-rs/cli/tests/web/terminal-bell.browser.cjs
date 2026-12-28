const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2].map(n => "00000000-0000-4000-8000-00000000000" + n);
async function verify(browser, touch) {
  const page = await browser.newPage({ viewport: { width: touch ? 320 : 1200, height: touch ? 440 : 800 }, isMobile: touch, hasTouch: touch });
  page.setDefaultTimeout(8000);
  const hit = el => touch ? el.tap() : el.click();
  const shells = [], writes = [], turns = [], errors = [];
  const readerDownload = Promise.withResolvers();
  const entry = i => page.locator("#session-entry-" + ids[i]);
  const shortcut = i => entry(i).locator(".row-terminal");
  const panel = page.locator("#workspace-terminal"), tabs = panel.locator("#terminal-tabs");
  const launch = page.locator("#toggle-workspace-terminal"), signal = page.locator("#terminal-bell-status");
  const next = panel.getByRole("button", { name: "Show next terminal bell" });
  const field = n => panel.locator("#terminal-pane-" + n + " .xterm-helper-textarea");
  const send = (n, method, params) => shells[n - 1].send(JSON.stringify({ method, params }));
  const print = (n, text) => send(n, "web/terminal/output", { data: Buffer.from(text).toString("base64") });
  async function fresh(i, n) {
    await hit(entry(i).locator(".row-more"));
    await hit(page.getByRole("menuitem", { name: "New terminal here" }));
    await expect(field(n)).toBeFocused();
    await expect.poll(() => shells.length).toBe(n);
  }
  page.on("pageerror", e => errors.push(e.message));
  try {
    await fixture(ids, ({ peer, method, id, params }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.177.4" });
      else if (method === "thread/list") {
        const listed = !params.archived && !params.sectionId && !params.attachedToThreadId &&
          (!params.sourceKinds?.length || params.sourceKinds.includes("cli"));
        const data = listed ? ids.map((id, i) => ({ id, name: "Fixture " + i, cwd: "/project", source: "cli", ephemeral: false,
          status: { type: "idle" }, updatedAt: 2 - i, historyMode: "paginated", canAcceptDirectInput: true })) : [];
        reply({ data: data.filter(t => !params.includedThreadIds || params.includedThreadIds.includes(t.id)), nextCursor: null });
      } else if (method === "web/terminal/open") { shells.push(peer); reply({ shell: "sh", cwd: "/project" }); }
      else if (method === "web/terminal/resize") reply({});
      else if (method === "web/terminal/write") { writes.push(params.data); reply({}); }
      else {
        if (["thread/resume", "turn/start", "turn/steer"].includes(method)) turns.push(method);
        return false;
      }
      return true;
    })(page);
    await page.route("**/terminal-output.js", async route => {
      await readerDownload.promise;
      await route.fallback();
    });
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await fresh(0, 1);
    print(1, "Visible\x07\r\n\x1b]2;Build\x07");
    await expect(tabs.locator('option[value="1"]')).toHaveText("Build · 1");
    await expect(signal).toBeEmpty();
    await hit(panel.locator("#terminal-hide"));
    print(1, "Unseen while hidden\x07\r\n");
    await expect(signal).toHaveText("1 terminal has an unread bell");
    await hit(launch);
    await expect(field(1)).toBeFocused();
    await expect(signal).toBeEmpty();
    if (!touch) {
      print(1, "Old output to review\r\n" + "continued\r\n".repeat(90));
      await hit(panel.getByRole("button", { name: "Find in terminal" }));
      await panel.getByRole("searchbox").fill("Old output to review");
      await expect(panel.locator(".xterm-rows")).toContainText("Old output to review");
      await field(1).focus();
      print(1, "New output at the prompt\x07\r\n");
      await expect(signal).toHaveText("1 terminal has an unread bell");
      await hit(next);
      await expect(panel.locator(".xterm-rows")).toContainText("New output at the prompt");
      await expect(signal).toBeEmpty();
      await hit(panel.locator("#terminal-find-close"));
    }
    await hit(panel.locator("#terminal-hide"));
    await fresh(1, 2);
    await hit(panel.locator("#terminal-hide"));
    await fresh(0, 3);
    await tabs.selectOption("2");
    await expect(field(2)).toBeFocused();
    await page.keyboard.insertText("unfinished");
    await expect.poll(() => writes.length).toBeGreaterThan(0);
    await hit(panel.locator("#terminal-hide"));
    const original = writes.slice(), line = "Scheduler finished " + "資料 ".repeat(15) + "at step 7";
    print(1, "old line\r\n".repeat(4800) + "\x1b]2;Build logs\x07\r\n" + line + "\x07\r\n" + "later output\r\n".repeat(90) + "\x07");
    await expect(signal).toHaveText("1 terminal has an unread bell");
    await expect(launch).toHaveAttribute("data-bell", "");
    await expect(shortcut(0)).toHaveAccessibleName("Show ringing terminal for Fixture 0");
    await expect(shortcut(1)).not.toHaveAttribute("data-bell");
    print(2, "\r\nSecond notification\x07\r\n");
    await expect(signal).toHaveText("2 terminals have unread bells");
    await hit(entry(0).locator(".row-more"));
    await hit(page.getByRole("menuitem", { name: "Read ringing terminal output" }));
    print(1, "new line\r\n".repeat(1000) + "\x1b]2;Trimmed first page\x07");
    await expect(tabs.locator('option[value="1"]')).toContainText("Trimmed first page");
    readerDownload.resolve();
    const reader = page.getByRole("dialog", { name: "Terminal output", exact: true }), text = reader.getByRole("textbox");
    assert.equal(await text.evaluate(e => e.value.slice(e.selectionStart, e.selectionEnd)), line);
    await expect(signal).toHaveText("1 terminal has an unread bell");
    await hit(reader.getByRole("button", { name: "Close", exact: true }));
    await expect(panel).toBeHidden();
    await expect(tabs).toHaveValue("2");
    await expect(shortcut(0)).not.toHaveAttribute("data-bell");

    print(1, "\r\nClosed shell notification\x07\r\n" + "more output\r\n".repeat(100));
    send(1, "web/terminal/exit", { exitCode: 0 });
    await expect(tabs.locator('option[value="1"]')).toContainText("(closed) · Bell");
    await hit(shortcut(0));
    await expect(tabs).toHaveValue("1");
    await expect(panel.locator("#terminal-pane-1 .xterm-rows")).toContainText("Closed shell notification");
    await expect(shortcut(1)).toHaveAttribute("data-bell", "");
    assert(await next.evaluate(button => {
      const r = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }));
    if (touch) await hit(next);
    else { await next.focus(); await next.press("Enter"); }
    await expect(tabs).toHaveValue("2");
    await expect(field(2)).toBeFocused();
    await expect(signal).toBeEmpty();
    await expect(next).toBeHidden();
    await expect(launch).not.toHaveAttribute("data-bell");

    print(3, "\r\nBefore full-screen program\x07\r\n\x1b[?1049hFull-screen program\r\n\x1b]2;Full-screen\x07");
    await expect(tabs.locator('option[value="3"]')).toContainText("Full-screen");
    await hit(panel.locator("#terminal-hide"));
    async function readFirstSessionBell() {
      await hit(entry(0).locator(".row-more"));
      await hit(page.getByRole("menuitem", { name: "Read ringing terminal output" }));
      await expect(text).toBeFocused();
    }
    await readFirstSessionBell();
    assert.equal(await text.evaluate(e => e.value.slice(e.selectionStart, e.selectionEnd)), "Before full-screen program");
    await hit(reader.getByRole("button", { name: "Close", exact: true }));
    print(3, "\x1b[?1049l\r\nExpired signal\x07\r\n" + "continued\r\n".repeat(5100) + "Still retained\r\n\x1b]2;Trimmed\x07");
    await expect(tabs.locator('option[value="3"]')).toContainText("Trimmed");
    await readFirstSessionBell();
    const atEnd = await text.evaluate(e => e.selectionStart === e.value.length && e.selectionEnd === e.value.length);
    assert(atEnd);
    await expect(text).toHaveValue(/Still retained/);
    await hit(reader.getByRole("button", { name: "Close", exact: true }));
    print(3, "\r\nRemaining shell\x07\r\n");
    await expect(signal).toHaveText("1 terminal has an unread bell");
    send(3, "web/terminal/accountChanged", {});
    await expect(panel).toBeHidden();
    await expect(signal).toBeEmpty();
    await expect(page.locator("#terminal-next-bell")).not.toHaveAttribute("title");
    await expect(shortcut(0)).toHaveCount(0);
    assert.deepEqual(writes, original);
    assert.deepEqual(turns, []);
    assert.deepEqual(errors, []);
  } finally { readerDownload.resolve(); await page.close(); }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false, true]) await verify(browser, touch); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
