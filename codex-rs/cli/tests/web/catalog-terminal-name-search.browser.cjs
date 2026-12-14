const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({ viewport: { width: touch ? 320 : 1200, height: touch ? 600 : 760 }, hasTouch: touch, isMobile: touch });
  page.setDefaultTimeout(9000);
  const hit = control => touch ? control.tap() : control.click();
  const ids = [1, 2].map(n => "00000000-0000-4000-8000-00000000000" + n);
  const threads = ids.map((id, i) => ({ id, name: ["Packaging", "Notes"][i], cwd: "/workspace",
    source: "cli", ephemeral: false, status: { type: "idle" }, historyMode: "paginated", updatedAt: 1700000000 - i }));
  const shells = [], requests = [], writes = [];
  const entry = i => page.locator("#session-entry-" + ids[i]), rows = page.locator("#session-list .session-row");
  const panel = page.locator("#workspace-terminal"), tabs = panel.locator("#terminal-tabs"), query = page.locator("#query");
  const show = n => page.locator('[data-terminal-match="show-' + n + '"]');
  const read = n => page.locator('[data-terminal-match="read-' + n + '"]');
  const send = (n, method, params) => shells[n - 1].send(JSON.stringify({ method, params }));
  const output = (n, text) => send(n, "web/terminal/output", { data: Buffer.from(text).toString("base64") });
  const title = (n, name) => output(n, "\x1b]2;" + name + "\x07");
  async function fresh(i, n) {
    await hit(entry(i).locator(".row-more"));
    await hit(page.getByRole("menuitem", { name: "New terminal here", exact: true }));
    await expect(tabs).toHaveValue(String(n));
    await expect(panel.locator("#terminal-directory")).toHaveText("/workspace");
    await expect.poll(() => shells.length).toBe(n);
    await hit(panel.locator("#terminal-hide"));
  }
  async function filter(k) {
    const choice = page.locator('#filters [data-filter="' + k + '"]');
    if (await choice.isVisible()) await hit(choice);
    else await page.locator("#more-filters").selectOption(k);
    await expect(choice).toHaveAttribute("aria-pressed", "true");
  }
  try {
    await fixture(ids, ({ method, params, peer, id }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.177.4" });
      else if (method === "thread/list") {
        let data = params.archived || params.sectionId || params.attachedToThreadId ||
          (params.sourceKinds?.length && !params.sourceKinds.includes("cli")) ? [] : threads;
        if (params.includedThreadIds) data = data.filter(t => params.includedThreadIds.includes(t.id));
        reply({ data, nextCursor: null });
      } else if (method === "web/terminal/open") {
        shells.push(peer);
        reply({ cwd: "/workspace", shell: "sh" });
      } else if (method === "web/terminal/write") {
        writes.push(params.data);
        reply({});
      } else if (method === "web/terminal/resize") reply({});
      else {
        if (method) requests.push({ method, params });
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await expect(rows).toHaveCount(2);
    await fresh(0, 1);
    await fresh(0, 2);
    await fresh(1, 3);
    title(1, "Parser [1] <review>");
    output(1, "Retained failure");
    title(2, "PARSER [1] watch");
    title(3, "Preview server");
    await expect(tabs.locator('option[value="2"]')).toContainText("PARSER [1]");
    send(1, "web/terminal/exit", { exitCode: 2 });
    await expect(tabs.locator('option[value="1"]')).toContainText("closed");
    const browse = entry(0).locator(".session-terminals-toggle");
    const group = entry(0).locator(".session-terminals-browser .row-terminal-matches");
    await hit(entry(0).locator(".row-more"));
    await hit(page.getByRole("menuitem", { name: "Browse session terminals", exact: true }));
    await expect(browse).toBeFocused();
    await expect(group.locator(".row-terminal-match")).toHaveCount(2);
    await read(1).focus();
    await read(1).press("Escape");
    await expect(browse).toHaveCount(0);
    await expect(entry(0).locator(".row-more")).toBeFocused();

    await filter("terminals");
    await expect(browse).toHaveAccessibleName("2 terminals for Packaging");
    await expect(browse).toHaveAttribute("aria-expanded", "false");
    await expect(entry(1).locator(".session-terminals-toggle")).toHaveCount(0);
    await browse.focus();
    await browse.press("Enter");
    await expect(browse).toHaveAttribute("aria-expanded", "true");
    await expect(show(1)).toHaveAccessibleName(/closed/);
    await hit(read(1));
    const retained = page.getByRole("dialog", { name: "Terminal output", exact: true });
    await expect(retained.getByRole("textbox")).toHaveValue(/Retained failure/);
    await hit(retained.getByRole("button", { name: "Close", exact: true }));
    await expect(read(1)).toBeFocused();
    await read(1).press("Escape");
    await expect(group).toBeHidden();
    await expect(browse).toBeFocused();
    await expect(tabs).toHaveValue("3");
    await filter("all");
    await query.fill("parser [1]");
    await expect(rows).toHaveCount(0);
    await filter("terminals");
    await expect(rows).toHaveCount(1);
    await expect(entry(0).locator(".row-terminal-match")).toHaveCount(2);
    await expect(show(1).locator("mark")).toHaveText("Parser [1]");
    await expect(show(2).locator("mark")).toHaveText("PARSER [1]");
    await expect(show(1)).toContainText("<review>");
    assert.equal(await show(1).locator("review").count(), 0);

    // A title that still matches can change between pressing and releasing a control.
    await show(2).focus();
    await page.keyboard.down("Enter");
    title(2, "Parser [1] rebuild");
    await expect(show(2)).toContainText("rebuild");
    await page.keyboard.up("Enter");
    await expect(panel).toBeHidden();
    const old = await read(2).elementHandle();
    await old.dispatchEvent("pointerdown", { isPrimary: true, button: 0, pointerType: "touch" });
    title(2, "Parser [1] rerun");
    await expect(show(2)).toContainText("rerun");
    await old.dispatchEvent("click", { detail: 1 });
    await expect(page.locator("#terminal-output-dialog")).toBeHidden();

    await hit(read(1));
    const reader = page.getByRole("dialog", { name: "Terminal output", exact: true });
    await expect(reader.getByRole("textbox")).toHaveValue(/Retained failure/);
    await expect(reader.locator("#terminal-output-name")).toContainText("Packaging");
    await hit(reader.getByRole("button", { name: "Close", exact: true }));
    await expect(read(1)).toBeFocused();
    await expect(panel).toBeHidden();
    await expect(tabs).toHaveValue("3");
    await hit(show(1));
    await expect(tabs).toHaveValue("1");
    await expect(panel.getByRole("status")).toContainText("exited");
    await hit(panel.locator("#terminal-hide"));
    await expect(show(1)).toBeFocused();

    title(2, "Plain shell");
    await expect(entry(0).locator(".row-terminal-match")).toHaveCount(1);
    output(2, "Live sibling transcript");
    await expect(browse).toHaveAccessibleName("1 other terminal for Packaging");
    await hit(browse);
    await expect(entry(0).locator(".row-terminal-match")).toHaveCount(2);
    await hit(read(2));
    await expect(reader.getByRole("textbox")).toHaveValue(/Live sibling transcript/);
    await hit(reader.getByRole("button", { name: "Close", exact: true }));
    await expect(query).toHaveValue("parser [1]");
    await read(2).press("Escape");
    await expect(show(1)).toBeVisible();
    await expect(show(2)).toHaveCount(0);
    title(3, "Parser [1] elsewhere");
    await expect(rows).toHaveCount(2);
    await expect(entry(1).locator(".row-terminal-match")).toHaveCount(1);
    await query.fill("Packaging");
    await expect(entry(0)).toBeVisible();
    await expect(page.locator(".row-terminal-match")).toHaveCount(0);
    await query.fill("parser [1]");
    await hit(show(1));
    await hit(panel.locator("#terminal-kill"));
    await expect(entry(0)).toHaveCount(0);
    await expect(rows).toHaveCount(1);
    await hit(panel.locator("#terminal-hide"));
    await hit(read(3));
    send(3, "web/terminal/accountChanged", {});
    await expect(reader).toBeHidden();
    await expect(page.locator(".row-terminal-match")).toHaveCount(0);
    assert.equal(shells.length, 3);
    assert.deepEqual(writes, []);
    assert(!requests.some(r => ["thread/resume", "turn/start", "turn/steer"].includes(r.method)));
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false, true]) await check(browser, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
