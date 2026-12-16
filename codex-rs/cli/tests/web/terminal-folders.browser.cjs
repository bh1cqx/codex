const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2].map(n => "00000000-0000-4000-8000-00000000000" + n);
async function check(browser, touch) {
  const page = await browser.newPage({ viewport: { width: touch ? 320 : 1240, height: touch ? 420 : 800 }, isMobile: touch, hasTouch: touch });
  page.setDefaultTimeout(8000);
  const hit = button => touch ? button.tap() : button.click();
  const panel = page.locator("#workspace-terminal"), tabs = panel.locator("#terminal-tabs");
  const entry = i => page.locator("#session-entry-" + ids[i]);
  const folder = panel.getByRole("button", { name: "Show terminal folders" }), header = panel.locator("#terminal-directory");
  const dialog = page.getByRole("dialog", { name: "Terminal folders", exact: true });
  const reported = dialog.locator('[data-folder-kind="reported"]'), starting = dialog.locator('[data-folder-kind="starting"]');
  const copyReported = reported.getByRole("button", {name:"Copy reported folder",exact:true}), copyStart = starting.getByRole("button", {name:"Copy starting folder",exact:true});
  const shells = [], writes = [], turns = [], errors = [];
  const send = (i, method, params) => shells[i].send(JSON.stringify({ method, params }));
  const output = (i, text) => send(i, "web/terminal/output", { data: Buffer.from(text).toString("base64") });
  const osc = url => "\x1b]7;" + url + "\x07";
  const roots = ["/project/Original folder", "/project/Peer"], first = "/nested/資料 %20# ملف";
  async function fresh(i, number, directory = roots[i]) {
    await hit(entry(i).locator(".row-more"));
    await hit(page.getByRole("menuitem", { name: "New terminal here" }));
    await expect(tabs).toHaveValue(String(number));
    await expect(header).toHaveText(directory);
  }
  async function inspectRow(i) {
    await hit(entry(i).locator(".row-more"));
    await hit(page.getByRole("menuitem", { name: "Terminal folders", exact: true }));
    await expect(dialog).toBeVisible();
  }
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.addInitScript(() => {
      window.copies = [];
      Object.defineProperty(navigator, "clipboard", { value: { async writeText(value) {
        if (window.denyCopy === "wait") await new Promise(resolve => { window.finishCopy = resolve; });
        if (window.denyCopy) throw Error("Clipboard unavailable");
        window.copies.push(value);
      } } });
    });
    await fixture(ids, ({ method, params, peer, id }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.177.4" });
      else if (method === "thread/list") {
        const listed = !params.archived && !params.sectionId && !params.attachedToThreadId &&
          (!params.sourceKinds?.length || params.sourceKinds.includes("cli"));
        const rows = listed ? ids.map((id, i) => ({ id, name: "Shared work", cwd: roots[i], source: "cli", ephemeral: false,
          status: { type: "idle" }, updatedAt: 2 - i, historyMode: "paginated", canAcceptDirectInput: true })) : [];
        reply({ data: rows.filter(t => !params.includedThreadIds || params.includedThreadIds.includes(t.id)), nextCursor: null });
      } else if (method === "web/terminal/open") {
        shells.push(peer);
        reply({ shell: "sh", cwd: shells.length === 3 ? "" : roots[ids.indexOf(params.threadId)], fileHost: "build-host" });
      } else if (method === "web/terminal/write") { writes.push(params.data); reply({}); }
      else if (method === "web/terminal/resize") reply({});
      else { if (["thread/resume", "turn/start", "turn/steer"].includes(method)) turns.push(method); return false; }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await fresh(0, 1);
    await expect(panel.locator("#terminal-folder-source")).toHaveText("Starting folder");
    await hit(folder);
    await expect(copyStart).toBeFocused();
    await expect(reported).toBeHidden();
    await hit(copyStart);
    await expect.poll(() => page.evaluate(() => window.copies.at(-1))).toBe(roots[0]);
    output(0, osc("file://BUILD-HOST./nested/%E8%B3%87%E6%96%99%20%2520%23%20%D9%85%D9%84%D9%81"));
    await expect(reported.locator("bdi")).toHaveText(first);
    await expect(starting.locator("bdi")).toHaveText(roots[0]);
    await hit(copyReported);
    await expect.poll(() => page.evaluate(() => window.copies.at(-1))).toBe(first);

    await copyReported.dispatchEvent("pointerdown", { isPrimary: true, button: 0, pointerType: "mouse" });
    output(0, "\r\n\r\n" + osc("file:///new") + "\x1b[1A" + osc("file:///earlier-row"));
    await expect(reported.locator("bdi")).toHaveText("/earlier-row");
    await copyReported.dispatchEvent("click", { detail: 1 });
    assert.equal(await page.evaluate(() => window.copies.length), 2);
    output(0, "\x1b[?1049h" + osc("file:///full-screen") + "\x1b[?1049l");
    output(0, "\x1b]2;Build log\x07");
    await expect(dialog.locator("#terminal-folder-name")).toContainText("Build log");
    await expect(reported.locator("bdi")).toHaveText("/earlier-row");
    await copyReported.focus();
    await page.keyboard.down("Space");
    output(0, osc("file:///during-space"));
    await expect(reported.locator("bdi")).toHaveText("/during-space");
    await page.keyboard.up("Space");
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await page.evaluate(() => window.copies.length), 2);
    await copyReported.press("Space");
    await expect.poll(() => page.evaluate(() => window.copies.at(-1))).toBe("/during-space");
    await page.evaluate(() => { window.denyCopy = "wait"; });
    await hit(copyReported);
    await page.waitForFunction(() => typeof window.finishCopy === "function");
    output(0, osc("file://remote.example/path"));
    await expect(reported).toBeHidden();
    await expect(copyStart).toBeFocused();
    await page.evaluate(() => window.finishCopy());
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(page.locator("#dialog")).toBeHidden();
    await page.evaluate(() => { window.denyCopy = "deny"; });
    await hit(copyStart);
    const manual = page.getByRole("dialog", { name: "Clipboard unavailable" });
    await expect(manual.getByRole("textbox")).toHaveValue(roots[0]);
    await hit(manual.getByRole("button", { name: "Close" }));
    await page.evaluate(() => { window.denyCopy = false; });
    const long = "/" + "long-資料/".repeat(160) + "result";
    output(0, osc("file://" + encodeURI(long)));
    await expect(reported.locator("bdi")).toHaveText(long);
    assert(await dialog.getByRole("button", { name: "Close" }).evaluate(button => {
      const r = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }));
    await hit(copyReported);
    await expect.poll(() => page.evaluate(() => window.copies.at(-1))).toBe(long);
    output(0, osc("file:///project/Original%20folder"));
    await expect(reported.locator("dt")).toHaveText("Reported and starting folder");
    await expect(starting).toBeHidden();
    await hit(dialog.getByRole("button", { name: "Close" }));
    await expect(folder).toBeFocused();
    await expect(panel.locator("#terminal-folder-source")).toHaveText("Reported folder");
    await hit(panel.locator("#terminal-hide"));
    await fresh(1, 2);
    output(0, osc("file:///retained") + "\x07");
    await expect(header).toHaveText(roots[1]);
    output(1, "Find this line\r\n$ ");
    await hit(panel.getByRole("button", { name: "Find in terminal" }));
    const query = panel.getByRole("searchbox");
    await query.fill("Find this line");
    await expect(panel.locator("#terminal-find-count")).toHaveText("1 of 1");
    for (const control of [folder, panel.getByRole("button", { name: "Show next terminal bell" })]) {
      assert(await control.evaluate(button => {
        const r = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }));
    }
    await hit(folder);
    await expect(starting.locator("bdi")).toHaveText(roots[1]);
    await hit(dialog.getByRole("button", { name: "Close" }));
    await expect(query).toHaveValue("Find this line");
    await hit(panel.locator("#terminal-find-close"));
    await hit(panel.locator("#terminal-hide"));
    send(0, "web/terminal/exit", { exitCode: 0 });
    await expect(tabs.locator('option[value="1"]')).toContainText("closed");
    await inspectRow(0);
    await expect(dialog.locator("#terminal-folder-name")).toContainText("closed");
    await expect(dialog.locator("#terminal-folder-owner")).toHaveText("Shared work");
    await expect(reported.locator("bdi")).toHaveText("/retained");
    await expect(panel).toBeHidden();
    await expect(tabs).toHaveValue("2");
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    await hit(close);

    // Two terminals have the same program title. Only the closed one has a folder yet.
    await fresh(0, 3, "");
    output(2, "\x1b]2;Build log\x07");
    await hit(panel.locator("#terminal-hide"));
    await hit(entry(0).locator(".row-more"));
    await hit(page.getByRole("menuitem", { name: "Browse session terminals" }));
    const folders = number => entry(0).locator('[data-terminal-match="folders-' + number + '"]');
    await expect(folders(1)).toHaveAccessibleName(/Build log.*1.*closed.*Shared work/);
    await expect(folders(3)).toHaveCount(0);
    await hit(folders(1));
    await expect(reported.locator("bdi")).toHaveText("/retained");
    await expect(starting.locator("bdi")).toHaveText(roots[0]);
    await hit(copyReported);
    await expect.poll(() => page.evaluate(() => window.copies.at(-1))).toBe("/retained");
    await hit(close);
    await expect(folders(1)).toBeFocused();
    await expect(panel).toBeHidden();
    await expect(tabs).toHaveValue("3");

    output(2, osc("file:///first-report"));
    await expect(folders(3)).toBeVisible();
    const old = await folders(3).elementHandle();
    await old.dispatchEvent("pointerdown", { isPrimary: true, button: 0, pointerType: "mouse" });
    output(2, osc("file://remote.example/withdrawn"));
    await expect(folders(3)).toHaveCount(0);
    output(2, osc("file:///next-report"));
    await expect(folders(3)).toBeVisible();
    await old.dispatchEvent("click", { detail: 1 });
    await expect(dialog).toBeHidden();
    await folders(3).focus();
    await page.keyboard.down("Enter");
    await expect(dialog).toBeHidden();
    await page.keyboard.up("Enter");
    await expect(copyReported).toBeFocused();
    await expect(reported.locator("bdi")).toHaveText("/next-report");
    await expect(starting).toBeHidden();
    output(2, osc("file://remote.example/withdrawn"));
    await expect(dialog.getByText("Folder unavailable")).toBeVisible();
    await expect(close).toBeFocused();
    await hit(close);
    await expect(entry(0).locator(".session-row")).toBeFocused();
    await hit(folders(1));
    send(1, "web/terminal/accountChanged", {});
    await expect(dialog).toBeHidden();
    await expect(page.locator("#terminal-folder-owner")).toBeEmpty();
    await expect(page.locator('#terminal-folders-dialog [data-folder-kind="reported"] bdi')).toBeEmpty();
    assert.deepEqual(writes, []);
    assert.deepEqual(turns, []);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false, true]) await check(browser, touch); }
  finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
