const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({ viewport: { width: touch ? 390 : 1200, height: 780 }, hasTouch: touch, isMobile: touch });
  page.setDefaultTimeout(9000);
  const hit = el => touch ? el.tap() : el.click();
  const ids = [1, 2].map(n => "00000000-0000-4000-8000-00000000000" + n);
  const threads = ids.map((id, i) => ({ id, name: ["Build review", "Interface review"][i], cwd: "/workspace", source: "cli",
    status: { type: "idle" }, historyMode: "paginated", ephemeral: false, updatedAt: 1700000000 - i }));
  const sockets = [], effects = [];
  const entry = i => page.locator("#session-entry-" + ids[i]), panel = page.locator("#workspace-terminal");
  const tabs = panel.locator("#terminal-tabs"), query = page.locator("#query");
  const rename = n => page.locator('[data-terminal-match="rename-' + n + '"]');
  const show = n => page.locator('[data-terminal-match="show-' + n + '"]');
  const dialog = page.getByRole("dialog", { name: "Rename terminal", exact: true });
  const field = dialog.getByRole("textbox", { name: "Name", exact: true });
  const save = dialog.getByRole("button", { name: "Save", exact: true });
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  const send = (n, method, params) => sockets[n - 1].send(JSON.stringify({ method, params }));
  const output = (n, data) => send(n, "web/terminal/output", { data: Buffer.from(data).toString("base64") });
  const title = (n, text) => output(n, "\x1b]2;" + text + "\x07");
  async function fresh(owner, n) {
    await hit(entry(owner).locator(".row-more"));
    await hit(page.getByRole("menuitem", { name: "New terminal here", exact: true }));
    await expect(tabs).toHaveValue(String(n));
    await expect(panel.locator("#terminal-directory")).toHaveText("/workspace");
    await hit(panel.locator("#terminal-hide"));
  }
  async function filter(key) {
    const b = page.locator('#filters [data-filter="' + key + '"]'), more = page.locator("#more-filters");
    await expect.poll(async () => await b.isVisible() || (await more.isVisible() &&
      await more.locator('option[value="' + key + '"]').evaluate(o => !o.hidden && !o.disabled))).toBe(true);
    if (await b.isVisible()) await hit(b);
    else await more.selectOption(key);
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
      } else if (method === "web/terminal/open") { sockets.push(peer); reply({ cwd: "/workspace", shell: "sh" }); }
      else if (method === "web/terminal/resize") reply({});
      else {
        if (["thread/name/set","thread/resume","turn/start","turn/steer","web/terminal/write"].includes(method)) effects.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await expect(page.locator(".session-row")).toHaveCount(2);
    await fresh(0, 1); await fresh(0, 2); await fresh(1, 3);
    title(1, "Build job"); title(2, "Build job"); title(3, "Peer");
    output(1, "\r\nBuild stopped\x07\r\n");
    send(1, "web/terminal/exit", { exitCode: 1 });
    const bells = page.locator("#terminal-bell-status");
    await expect(bells).toHaveText("1 terminal has an unread bell");
    await filter("ringing");

    await show(1).focus();
    await show(1).press("F2");
    await expect(field).toBeFocused();
    await expect(dialog.locator("#terminal-name-number")).toHaveText("Terminal 1 (closed)");
    await expect(dialog.locator("#terminal-name-target")).toHaveText("Build job");
    await expect(dialog.locator("#terminal-name-owner")).toHaveText("Build review");
    await field.fill("  Retained   <job>  ");
    await page.keyboard.down("Enter");
    await expect(dialog).toBeVisible();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await expect(show(1)).toBeFocused();
    await expect(show(1)).toContainText("Retained <job>");
    assert.equal(await show(1).locator("job").count(), 0);
    await expect(bells).toHaveText("1 terminal has an unread bell");
    await expect(panel).toBeHidden();
    await expect(tabs).toHaveValue("3");

    await query.fill("Retained <job>");
    await hit(rename(1));
    await field.fill("");
    await hit(save);
    await expect(page.locator(".session-row")).toHaveCount(0);
    await expect(bells).toHaveText("1 terminal has an unread bell");
    await expect(query).toHaveValue("Retained <job>");
    assert(await page.evaluate(() => Boolean(document.activeElement.closest("#filters"))));
    await query.fill("");
    await filter("terminals");
    await hit(entry(0).locator(".session-terminals-toggle"));
    await hit(rename(2));
    await field.fill("Pending edit");
    await field.dispatchEvent("compositionstart");
    await dialog.locator("form").evaluate(form => form.requestSubmit());
    await expect(dialog).toBeVisible();
    await field.dispatchEvent("compositionend", { data: "Pending edit" });
    title(2, "New program");
    await expect(field).toHaveAttribute("placeholder", "New program");
    await expect(field).toHaveValue("Pending edit");
    await save.dispatchEvent("pointerdown", { isPrimary: true, button: 0, pointerType: "mouse" });
    await hit(cancel);
    await expect(rename(2)).toBeFocused();
    await hit(rename(1));
    await field.fill("Another edit");
    await save.dispatchEvent("click", { detail: 1 });
    await expect(dialog).toBeVisible();
    await expect(show(1)).toContainText("Build job");
    await field.press("Escape");
    await expect(rename(1)).toBeFocused();
    await expect(show(2)).toContainText("New program");

    await hit(entry(1).locator(".row-more"));
    await expect(page.getByRole("menuitem", { name: "Rename", exact: true })).toBeVisible();
    const staleSingle = await page.getByRole("menuitem", { name: "Rename terminal", exact: true }).elementHandle();
    await page.keyboard.press("Escape");
    await fresh(1, 4);
    await hit(page.locator("#toggle-workspace-terminal"));
    await tabs.selectOption("3");
    await hit(panel.locator("#terminal-kill"));
    await expect(tabs).toHaveValue("4");
    await hit(panel.locator("#terminal-hide"));
    await staleSingle.dispatchEvent("click", { detail: 1 });
    await expect(dialog).toBeHidden();
    await hit(entry(1).locator(".row-more"));
    await hit(page.getByRole("menuitem", { name: "Rename terminal", exact: true }));
    await expect(dialog.locator("#terminal-name-number")).toHaveText("Terminal 4");
    await field.fill("Private tab label");
    send(4, "web/terminal/accountChanged", {});
    await expect(dialog).toBeHidden();
    await expect(page.locator("#terminal-name")).toHaveValue("");
    await expect(page.locator("#terminal-name-target")).toBeEmpty();
    await expect(page.locator("#terminal-name-owner")).toBeEmpty();
    await expect(page.locator("#terminal-name-number")).toBeEmpty();
    assert.equal(await page.locator("#terminal-name").getAttribute("placeholder"), null);
    assert.deepEqual(effects, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false, true]) await check(browser, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
