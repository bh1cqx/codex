const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({ viewport: { width: touch ? 320 : 1200, height: touch ? 600 : 800 }, hasTouch: touch, isMobile: touch });
  page.setDefaultTimeout(9000);
  const hit = control => touch ? control.tap() : control.click();
  const threads = ["Issue #2", "Review"].map((name, i) => ({
    id: "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"),
    name, cwd: "/project/" + i, source: "cli", ephemeral: false, canAcceptDirectInput: true,
    historyMode: "paginated", status: { type: "idle" }, updatedAt: 1700000000 - i,
  }));
  const entry = i => page.locator("#session-entry-" + threads[i].id);
  const rows = page.locator("#session-list .session-row"), panel = page.locator("#workspace-terminal");
  const query = page.locator("#query"), tabs = panel.locator("#terminal-tabs"), hide = panel.locator("#terminal-hide");
  const matched = page.locator("#session-list .row-terminal-matches .terminal-match-show");
  const reader = page.locator("#terminal-output-dialog"), outputField = reader.locator("#terminal-output-text");
  const shells = [], calls = [], writes = [], errors = [];
  function send(n, method, params) { shells[n - 1].send(JSON.stringify({ method, params })); }
  function output(n, text) { send(n, "web/terminal/output", {data: Buffer.from(text).toString("base64")}); }
  async function filter(key) {
    const button = page.locator('#filters [data-filter="' + key + '"]');
    if (await button.isVisible()) await hit(button);
    else await page.locator("#more-filters").selectOption(key);
    await expect(button).toHaveAttribute("aria-pressed", "true");
  }
  async function create(i, n) {
    await hit(entry(i).locator(".row-more"));
    await hit(page.getByRole("menuitem", {name:"New terminal here",exact:true}));
    await expect(tabs).toHaveValue(String(n));
    await expect(panel.locator("#terminal-directory")).toHaveText(threads[i].cwd);
    await hit(hide);
  }
  try {
    page.on("pageerror", e => errors.push(e.message));
    await fixture(threads.map(t => t.id), ({peer, id, method, params}) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      calls.push({ method, params });
      if (method === "initialize") reply({userAgent:"codex/0.177.4"});
      else if (method === "thread/list") {
        let data = params.archived || params.sectionId || params.attachedToThreadId ||
          (params.sourceKinds?.length && !params.sourceKinds.includes("cli")) ? [] : threads;
        if (params.includedThreadIds) data = data.filter(t => params.includedThreadIds.includes(t.id));
        if (params.cwd) data = data.filter(t => t.cwd === params.cwd);
        reply({ data, nextCursor: null });
      } else if (method === "web/terminal/open") {
        shells.push(peer);
        reply({shell:"sh", cwd:threads.find(t => t.id === params.threadId)?.cwd || "/console"});
      } else if (method === "web/terminal/write") { writes.push(params.data); reply({}); }
      else if (method === "web/terminal/resize") reply({});
      else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await expect(rows).toHaveCount(2);
    await create(0, 1);
    await create(1, 2);
    await create(1, 3);
    output(1, "\x1b]2;Shared task #2\x07first marked line\x07");
    output(2, "\x1b]2;Worker 2\x07second marked line\x07");
    output(3, "\x1b]2;Worker 2\x07other shell");
    send(2, "web/terminal/exit", {exitCode:0});
    await hit(page.locator("#toggle-workspace-terminal"));
    await hit(panel.getByRole("button", {name:"Maximize terminal panel"}));
    await hit(panel.getByRole("button", {name:"New terminal",exact:true}));
    await expect(tabs).toHaveValue("4");
    await panel.locator("#terminal-pane-4 .xterm-helper-textarea").press("x");
    await expect.poll(() => writes.length).toBe(1);
    await hit(hide);
    const before = calls.length;
    await filter("terminals");
    await hit(entry(1).getByRole("button",{name:"2 terminals for Review"}));
    await query.fill("#0002");
    await expect(rows).toHaveCount(1);
    await expect(entry(1)).toBeVisible();
    await expect(matched).toHaveCount(1);
    await expect(matched).toHaveAttribute("data-terminal-match","show-2");
    await expect(matched.locator("mark")).toHaveText("2");
    assert.equal(await matched.locator("mark").evaluate(mark => mark.previousSibling.textContent), "Worker 2 · ");
    await expect(entry(1).locator(".session-terminals-browser")).toHaveCount(0);
    await query.fill("");
    await expect(entry(1).getByRole("button",{name:"2 terminals for Review"})).toHaveAttribute("aria-expanded","true");

    await query.fill("#2");
    await query.focus();
    await page.keyboard.down("Enter");
    await query.fill("#1");
    await page.keyboard.up("Enter");
    await expect(panel).toBeHidden();
    await expect(tabs).toHaveValue("4");
    await query.fill("#4");
    await expect(rows).toHaveCount(0);
    await query.press("Enter");
    await expect(panel).toBeHidden();
    await query.fill("#2");
    await filter("all");
    await expect(rows).toHaveCount(1);
    await expect(entry(0)).toBeVisible();
    await filter("terminals");
    await expect(entry(1)).toBeVisible();
    await hit(page.locator("#filter-directory"));
    const directory = page.locator("#dialog");
    await directory.getByRole("searchbox").fill(threads[0].cwd);
    await hit(directory.getByRole("button",{name:"Filter",exact:true}));
    await expect(rows).toHaveCount(0);
    await hit(page.locator("#clear-directory"));
    await expect(matched).toHaveAttribute("data-terminal-match","show-2");

    await filter("ringing");
    await expect(matched).toHaveAttribute("data-terminal-match","show-2");
    await query.fill("#3");
    await expect(rows).toHaveCount(0);
    await query.fill("#2");
    await query.focus();
    await query.evaluate(el => el.setSelectionRange(1, 2, "backward"));
    await page.keyboard.down("Shift");
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await expect(reader).toBeHidden();
    await page.keyboard.up("Enter");
    await page.keyboard.up("Shift");
    await expect(outputField).toBeFocused();
    assert.equal(await outputField.evaluate(el => el.value.slice(el.selectionStart,el.selectionEnd)), "second marked line");
    await expect(tabs).toHaveValue("4");
    await expect(panel).toBeHidden();
    await hit(reader.getByRole("button",{name:"Close",exact:true}));
    await expect(query).toBeFocused();
    await expect(query).toHaveValue("#2");
    assert.deepEqual(await query.evaluate(el => [el.selectionStart,el.selectionEnd,el.selectionDirection]),[1,2,"backward"]);
    await expect(rows).toHaveCount(0);
    await query.fill("#1");
    await expect(matched).toHaveAttribute("data-terminal-match","show-1");
    await filter("terminals");
    await query.fill("#2");
    if (touch) await hit(matched);
    else { await query.focus(); await query.press("Enter"); }
    await expect(tabs).toHaveValue("2");
    await expect(panel).toBeVisible();
    assert.equal(writes.length,1);
    assert(!calls.slice(before).some(m => ["thread/resume","thread/start","turn/start","turn/steer"].includes(m.method)));
    assert(!calls.slice(before).some(m => typeof m.params?.searchTerm === "string" && m.params.searchTerm.startsWith("#")));
    assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false,true]) await check(browser,touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode=1; });
