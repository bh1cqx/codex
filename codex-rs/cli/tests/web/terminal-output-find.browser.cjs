const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2].map(n => "00000000-0000-4000-8000-00000000000" + n);
async function verify(browser, touch) {
  const page = await browser.newPage({ viewport: { width: touch ? 320 : 1220, height: touch ? 400 : 800 }, hasTouch: touch, isMobile: touch });
  page.setDefaultTimeout(9000);
  const hit = button => touch ? button.tap() : button.click();
  const panel = page.locator("#workspace-terminal"), tabs = panel.locator("#terminal-tabs");
  const dialog = page.getByRole("dialog", { name: "Terminal output", exact: true });
  const field = dialog.getByRole("textbox"), toggle = dialog.getByRole("button", { name: "Find in terminal output" });
  const query = dialog.getByRole("searchbox"), count = dialog.locator("#terminal-output-find-count");
  const prev = dialog.getByRole("button", { name: "Previous output match" }), next = dialog.getByRole("button", { name: "Next output match" });
  const copy = dialog.getByRole("button", { name: "Copy selection" });
  const peers = [], writes = [], turns = [], errors = [];
  const entry = i => page.locator("#session-entry-" + ids[i]);
  const send = (i, method, params) => peers[i].send(JSON.stringify({ method, params }));
  const output = (i, text) => send(i, "web/terminal/output", { data: Buffer.from(text).toString("base64") });
  const selection = () => field.evaluate(e => e.value.slice(e.selectionStart, e.selectionEnd));
  async function fresh(i) {
    await hit(entry(i).locator(".row-more"));
    await hit(page.getByRole("menuitem", { name: "New terminal here" }));
    await expect(tabs).toHaveValue(String(i + 1));
    await expect.poll(() => peers.length).toBe(i + 1);
  }
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.addInitScript(() => {
      window.copies = [];
      Object.defineProperty(navigator, "clipboard", { value: { async writeText(text) { window.copies.push(text); } } });
    });
    await fixture(ids, ({ method, params, peer, id }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.177.4" });
      else if (method === "thread/list") {
        const listed = !params.archived && !params.sectionId && !params.attachedToThreadId &&
          (!params.sourceKinds?.length || params.sourceKinds.includes("cli"));
        const rows = listed ? ids.map((id, i) => ({ id, name: "Workspace " + i, cwd: "/project", source: "cli", ephemeral: false,
          updatedAt: 2 - i, status: { type: "idle" }, historyMode: "paginated", canAcceptDirectInput: true })) : [];
        reply({ data: rows.filter(t => !params.includedThreadIds || params.includedThreadIds.includes(t.id)), nextCursor: null });
      } else if (method === "web/terminal/open") { peers.push(peer); reply({ shell: "sh", cwd: "/project" }); }
      else if (method === "web/terminal/write") { writes.push(params.data); reply({}); }
      else if (method === "web/terminal/resize") reply({});
      else { if (["turn/start", "turn/steer", "thread/resume"].includes(method)) turns.push(method); return false; }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await fresh(0);
    const lines = Array.from({ length: 160 }, (_, i) => "output line " + (i + 1));
    lines[9] = "first K.[7] result"; lines[79] = "資料 ".repeat(22) + "second K.[7] result"; lines[140] = "last k.[7] output";
    lines[39] = "ﬀ Start port port";
    lines[79] += " report PORT_name port;port";
    lines[80] = "👩‍🔬 PORT port";
    const reference = "src/issue.rs:2";
    lines[30] = "\x1b]7;file:///first\x07" + reference;
    lines[130] = "\x1b]7;file:///second\x07" + reference;
    const long = "x".repeat(33000) + "K";
    lines.push(long);
    output(0, lines.join("\r\n"));
    send(0, "web/terminal/exit", { exitCode: 0 });
    await expect(tabs.locator('option[value="1"]')).toContainText("closed");
    await hit(panel.locator("#terminal-hide")); await fresh(1);
    output(1, "peer marker\r\n$ ");
    await hit(panel.getByRole("button", { name: "Find in terminal" }));
    const live = panel.locator("#terminal-find-query"); await live.fill("peer marker");
    await expect(panel.locator("#terminal-find-count")).toHaveText("1 of 1");
    await hit(entry(0).locator(".row-more")); await hit(page.getByRole("menuitem", { name: "Read terminal output" }));
    await expect(field).toBeFocused();
    await field.evaluate(e => { const start = e.value.indexOf("K.[7]"); e.setSelectionRange(start, start + 5, "backward"); });
    const original = await field.evaluate(e => [e.selectionStart, e.selectionEnd, e.selectionDirection]);
    if (touch) await hit(toggle); else await field.press("Control+f");
    await expect(query).toBeFocused(); await expect(query).toHaveValue("K.[7]");
    await expect(count).toHaveText("2 of 3 · Line 80");
    await expect(dialog.locator("#terminal-output-word")).toHaveText("K.[7]");
    await query.press("Enter"); await expect(count).toHaveText("3 of 3 · Line 141");
    assert.equal(await selection(), "k.[7]");
    const originalTop = await field.evaluate(el => {
      const { get, set } = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
      el.valueWrites = 0;
      Object.defineProperty(el, "value", {
        configurable: true, get, set(value) { el.valueWrites++; set.call(this, value); },
      });
      const top = el.scrollTop;
      el.scrollTop = 0;
      return top;
    });
    await query.fill("k.[");
    assert.equal(await selection(), "k.[");
    await expect(count).toHaveText("3 of 3 · Line 141");
    assert.deepEqual(await field.evaluate(el => [el.valueWrites, el.scrollTop]), [0, originalTop]);
    await query.press("Shift+Enter"); await expect(count).toHaveText("2 of 3 · Line 80");
    await query.press("Enter"); await expect(count).toHaveText("3 of 3 · Line 141");
    assert.deepEqual(await field.evaluate(el => [el.valueWrites, el.scrollTop]), [0, originalTop]);
    await hit(next); await expect(count).toHaveText("1 of 3 · Line 10");
    assert(await field.evaluate(el => {
      const range = el.createValueRange?.(el.selectionStart, el.selectionStart);
      if (!range) return true;
      const caret = range.getBoundingClientRect(), box = el.getBoundingClientRect();
      return !el.valueWrites && caret.top >= box.top && caret.bottom <= box.bottom;
    }));
    await field.evaluate(el => { delete el.value; });
    await hit(prev); await expect(count).toHaveText("3 of 3 · Line 141");
    await query.focus(); await query.press("Shift+Enter"); await expect(count).toHaveText("2 of 3 · Line 80");
    await query.dispatchEvent("keydown", { key: "Enter", isComposing: true, bubbles: true });
    await expect(count).toHaveText("2 of 3 · Line 80");
    await query.dispatchEvent("compositionstart");
    await query.fill("資料");
    await expect(count).toHaveText("2 of 3 · Line 80");
    await query.dispatchEvent("compositionend", { data: "資料" });
    await expect(count).toHaveText(/of 22/);
    await query.fill("missing text"); await expect(count).toHaveText("No matches"); await expect(next).toBeDisabled();
    assert.deepEqual(await field.evaluate(e => [e.selectionStart, e.selectionEnd, e.selectionDirection]), original);
    await query.fill(""); await expect(count).toBeEmpty();
    await query.press("Escape"); await expect(dialog).toBeVisible(); await expect(field).toBeFocused();
    await field.evaluate(e => e.setSelectionRange(0, 0)); await field.press("Meta+f"); await query.fill(reference);
    await expect(count).toHaveText("1 of 2 · Line 31");
    await copy.dispatchEvent("pointerdown", { isPrimary: true, button: 0, pointerType: "mouse" });
    await query.press("Enter"); await copy.dispatchEvent("click", { detail: 1 });
    assert.deepEqual(await page.evaluate(() => window.copies), []);
    await expect(count).toHaveText("2 of 2 · Line 131");
    await hit(copy); assert.deepEqual(await page.evaluate(() => window.copies), [reference]);
    await hit(dialog.getByRole("button", { name: "Open file", exact: true }));
    const chooser = page.getByRole("dialog", { name: "Open relative file" });
    await expect(chooser.getByRole("textbox")).toHaveValue("/second");
    await hit(chooser.getByRole("button", { name: "Cancel" }));
    await expect(count).toHaveText("2 of 2 · Line 131");
    await hit(dialog.getByRole("button", { name: "Select lines" }));
    await expect(query).toBeHidden(); await field.press("Escape"); assert.equal(await selection(), reference);
    await field.press("Control+f"); await query.fill("X".repeat(33000) + "k");
    await expect(count).toHaveText("1 of 1 · Line 161");
    assert.equal(await selection(), long);
    await query.fill(reference);
    await expect(count).toHaveText("1 of 2 · Line 31");
    const lastStart = await field.evaluate((el, text) => el.value.lastIndexOf(text), reference);
    await field.evaluate((el, at) => el.setSelectionRange(at, at), lastStart);
    await hit(next); await expect(count).toHaveText("2 of 2 · Line 131");
    await field.evaluate((el, at) => el.setSelectionRange(at, at), lastStart);
    await hit(prev); await expect(count).toHaveText("1 of 2 · Line 31");
    await field.evaluate(el => el.setSelectionRange(0, 0));
    await hit(prev); await expect(count).toHaveText("2 of 2 · Line 131");
    const perLine = dialog.getByRole("button", { name: "One match per line" });
    await expect(perLine).toHaveAttribute("aria-pressed", "false");
    await query.fill("port");
    await hit(dialog.getByRole("button", { name: "Whole words" }));
    await query.press("Enter");
    await expect(count).toHaveText("2 of 6 · Line 40");
    const firstPort = await field.evaluate(el => el.value.indexOf("port"));
    await hit(perLine);
    await expect(count).toHaveText("1 of 3 lines · Line 40");
    assert.equal(await field.evaluate(el => el.selectionStart), firstPort);
    await query.press("Enter");
    await expect(count).toHaveText("2 of 3 lines · Line 80");
    assert.equal(await field.evaluate(el => el.selectionStart), await field.evaluate(el => el.value.indexOf("port;")));
    await query.press("F3");
    await expect(count).toHaveText("3 of 3 lines · Line 81");
    assert.equal(await selection(), "PORT");
    await hit(next); await expect(count).toHaveText("1 of 3 lines · Line 40");
    await hit(prev); await expect(count).toHaveText("3 of 3 lines · Line 81");
    await hit(dialog.getByRole("button", { name: "Match case" }));
    await expect(count).toHaveText("3 of 3 lines · Line 81");
    assert.equal(await selection(), "port");
    await query.fill("missing text"); await expect(count).toHaveText("No matching lines");
    await query.fill("X".repeat(33000) + "k"); await expect(count).toHaveText("No matching lines");
    await hit(dialog.getByRole("button", { name: "Match case" }));
    await expect(count).toHaveText("1 of 1 line · Line 161"); assert.equal(await selection(), long);
    await field.evaluate(el => el.setSelectionRange(0, 0));
    await expect(count).toHaveText("1 line");
    await query.press("Escape"); await field.press("Control+f");
    await expect(perLine).toHaveAttribute("aria-pressed", "false");
    send(1, "web/terminal/accountChanged", {}); await expect(dialog).toBeHidden();
    await expect(page.locator("#terminal-output-query")).toHaveValue(""); await expect(page.locator("#terminal-output-after")).toBeEmpty();
    await expect(page.locator("#terminal-output-text")).toHaveValue("");
    assert.deepEqual(writes, []); assert.deepEqual(turns, []); assert.deepEqual(errors, []);
  } finally { await page.close(); }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false, true]) await verify(browser, touch); } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
