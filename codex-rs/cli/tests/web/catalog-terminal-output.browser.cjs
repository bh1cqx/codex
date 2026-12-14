const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2, 3, 4].map(n => "00000000-0000-4000-8000-00000000000" + n);
async function check(browser, touch) {
  const page = await browser.newPage({ viewport: { width: touch ? 320 : 1280, height: touch ? 480 : 800 }, hasTouch: touch, isMobile: touch });
  page.setDefaultTimeout(9000);
  const shells = [], writes = [], resumes = [], turns = [];
  const hit = el => touch ? el.tap() : el.click();
  const entry = i => page.locator("#session-entry-" + ids[i]);
  const row = i => entry(i).locator(".session-row"), more = i => entry(i).locator(".row-more");
  const panel = page.locator("#workspace-terminal"), tabs = panel.locator("#terminal-tabs");
  const dialog = page.getByRole("dialog", { name: "Terminal output", exact: true }), output = dialog.getByRole("textbox");
  const menu = page.locator("#row-menu"), item = name => menu.getByRole("menuitem", { name, exact: true });
  const field = n => panel.locator(`#terminal-pane-${n} .xterm-helper-textarea`);
  let allowModule;
  const moduleGate = new Promise(resolve => { allowModule = resolve; });
  const pair = () => panel.locator(".terminal-screen[data-pane]").evaluateAll(nodes =>
    nodes.map(node => [node.dataset.pane, node.id]).sort(([a], [b]) => a.localeCompare(b)));
  async function fresh(i, number) {
    await hit(more(i));
    await hit(item("New terminal here"));
    await expect(field(number)).toBeFocused();
    await expect(panel.locator(`#terminal-pane-${number} .xterm-rows`)).toContainText("Output " + number);
  }
  async function read(i) {
    await hit(more(i));
    const action = item("Read terminal output");
    await expect(action).toHaveAttribute("aria-haspopup", "dialog");
    await expect(action).toHaveAttribute("aria-controls", "terminal-output-dialog");
    await hit(action);
    await expect(output).toBeFocused();
  }
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: {
        async writeText(s) {
          if (window.delayCopy) {
            await new Promise(done => { window.finishCopy = done; });
            throw Error("Clipboard unavailable");
          }
          window.copiedText = s;
        },
      } });
    });
    await fixture(ids, ({ peer, method, params, id }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.177.4" });
      else if (method === "thread/list") {
        const names = ["Shared notes", "Second", "Shared notes", "No terminal"];
        let data = ids.map((threadId, i) => ({
          id: threadId, name: names[i], cwd: "/project", updatedAt: 4 - i,
          source: "cli", ephemeral: false, status: { type: "idle" }, historyMode: "paginated", canAcceptDirectInput: true,
        }));
        if (params.archived || params.sectionId || params.attachedToThreadId ||
            (params.sourceKinds?.length && !params.sourceKinds.includes("cli"))) data = [];
        if (params.includedThreadIds) data = data.filter(t => params.includedThreadIds.includes(t.id));
        reply({ data, nextCursor: null });
      } else if (method === "web/terminal/open") {
        const n = shells.length + 1;
        shells.push({ peer, owner: params.threadId });
        reply({ shell: "sh", cwd: "/project" });
        peer.send(JSON.stringify({ method: "web/terminal/output", params: { data: Buffer.from("Output " + n + "\r\n$ ").toString("base64") } }));
      } else if (method === "web/terminal/resize") reply({});
      else if (method === "web/terminal/write") { writes.push(params.data); reply({}); }
      else {
        if (method === "thread/resume") resumes.push(params.threadId);
        if (["turn/start", "turn/steer", "thread/queue/add"].includes(method)) turns.push(method);
        return false;
      }
      return true;
    })(page);
    await page.route("**/xterm.js", async route => { await moduleGate; await route.fallback(); });
    await page.goto(origin + "/#token=test");
    await row(0).waitFor();
    await hit(more(0));
    await expect(item("Read terminal output")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await hit(more(0));
    await hit(item("New terminal here"));
    await expect(panel).toBeVisible();
    await hit(panel.locator("#terminal-hide"));
    await hit(more(0));
    await expect(item("Show session terminal")).toBeVisible();
    await expect(item("Read terminal output")).toHaveCount(0);
    allowModule();
    await expect(item("Read terminal output")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect.poll(() => shells.length).toBe(1);
    for (let i = 1; i < 3; i++) {
      await fresh(i, i + 1);
      if (i < 2) await hit(panel.locator("#terminal-hide"));
    }
    await hit(panel.locator("#terminal-split"));
    const original = await pair(), active = await tabs.inputValue();
    assert.deepEqual(new Set(original.map(([, id]) => id)), new Set(["terminal-pane-2", "terminal-pane-3"]));
    await hit(panel.locator("#terminal-hide"));
    await read(0);
    await expect(panel).toBeHidden();
    await expect(output).toHaveValue("Output 1\n$ ");
    await expect(output).toHaveAccessibleName(/Shared notes/);
    await hit(dialog.getByRole("button", { name: "Copy all", exact: true }));
    await expect.poll(() => page.evaluate(() => window.copiedText)).toBe("Output 1\n$ ");
    await hit(dialog.getByRole("button", { name: "Close", exact: true }));
    await expect(more(0)).toBeFocused();
    await expect(tabs).toHaveValue(active);
    assert.deepEqual(await pair(), original);

    await read(0);
    await page.evaluate(() => { window.delayCopy = true; });
    await hit(dialog.getByRole("button", { name: "Copy all", exact: true }));
    await expect.poll(() => page.evaluate(() => typeof window.finishCopy)).toBe("function");
    await output.press("Escape");
    await read(2);
    await page.evaluate(() => { window.finishCopy(); window.delayCopy = false; });
    await expect(page.getByRole("dialog", { name: "Clipboard unavailable" })).toBeHidden();
    await expect(output).toBeFocused();
    await expect(output).toHaveValue("Output 3\n$ ");
    await output.press("Escape");

    const select = page.locator("#select-sessions"), actions = page.locator("#selection-actions");
    await hit(select);
    if (await row(0).getAttribute("aria-pressed") !== "true") await hit(row(0));
    if (await row(2).getAttribute("aria-pressed") === "true") await hit(row(2));
    await hit(actions);
    await hit(item("Read terminal output"));
    await expect(output).toHaveValue("Output 1\n$ ");
    await output.press("Escape");
    await expect(actions).toBeFocused();
    await hit(row(1));
    await hit(actions);
    await expect(item("Read terminal output")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await hit(select);

    await hit(page.locator("#toggle-workspace-terminal"));
    await hit(panel.getByRole("button", { name: "Find in terminal" }));
    const query = panel.getByRole("searchbox");
    await query.fill("Output " + active);
    await expect(panel.locator("#terminal-find-count")).toContainText("of");
    await row(0).press("Shift+F10");
    await item("Read terminal output").press("Enter");
    await expect(output).toHaveValue("Output 1\n$ ");
    await output.press("Escape");
    await expect(row(0)).toBeFocused();
    await expect(query).toHaveValue("Output " + active);
    await expect(tabs).toHaveValue(active);
    assert.deepEqual(await pair(), original);
    await query.press("Escape");
    await hit(panel.locator("#terminal-hide"));

    shells[0].peer.send(JSON.stringify({ method: "web/terminal/exit", params: { exitCode: 0 } }));
    await expect(entry(0).locator(".row-terminal")).toHaveAccessibleName(/closed/i);
    await read(0);
    await expect(output).toHaveAccessibleName(/closed.*Shared notes/);
    await expect(output).toHaveValue("Output 1\n$ ");
    shells[1].peer.send(JSON.stringify({ method: "web/terminal/accountChanged", params: {} }));
    await expect(dialog).toBeHidden();
    await expect(page.locator("#terminal-output-text")).toHaveValue("");
    await expect(page.locator("#terminal-output-name")).toBeEmpty();
    await expect(page.locator("#terminal-output-name")).not.toHaveAttribute("title", /./);
    await hit(more(0));
    await expect(item("Read terminal output")).toHaveCount(0);
    assert.deepEqual(shells.map(sh => sh.owner), ids.slice(0, 3));
    assert.deepEqual(writes, []);
    assert.deepEqual(resumes, []);
    assert.deepEqual(turns, []);
  } finally { allowModule(); await page.close(); }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false, true]) await check(browser, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
