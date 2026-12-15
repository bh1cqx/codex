const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = "/workspace/notes";
function session(n, name, cwd, parent, agentPath) {
  return { id: id(n), name, cwd, updatedAt: 100 - n, historyMode: "paginated", status: { type: "notLoaded" },
    source: parent ? { subAgent: { thread_spawn: { parent_thread_id: id(parent), agent_path: agentPath } } } : "cli",
    ...(parent && { parentThreadId: id(parent), threadSource: "subagent" }) };
}

async function check(browser, width, touch) {
  const page = await browser.newPage({ viewport: { width, height: 780 }, hasTouch: touch, isMobile: touch });
  const rows = [session(1, "Planning", project), session(2, "Notes", project, 1, "/root/notes"),
    session(3, "Details", project, 2, "/root/notes/details"), session(4, "Other project", "/elsewhere"),
    session(5, "Review", project, 4, "/root/review")];
  const colors = Object.fromEntries([1, 2, 3, 5].map(n => [id(n), "blue"]));
  const errors = [], writes = [];
  let ownerChecks = 0;
  const list = page.locator("#session-list"), query = page.locator("#query");
  const toggle = n => list.locator('button[aria-controls="session-agent-children-' + id(n) + '"]');
  const row = n => list.locator('.session-row[data-thread-id="' + id(n) + '"]');
  const hit = control => touch ? control.tap() : control.click();
  const folded = (n, yes) => expect(toggle(n)).toHaveAttribute("aria-expanded", String(!yes));
  const filterDirectory = async () => {
    await hit(list.locator("#session-entry-" + id(1) + " > .session-face > .row-more"));
    await hit(page.getByRole("menuitem", { name: "Filter to this directory", exact: true }));
    await expect(page.locator("#clear-directory")).toBeVisible();
  };
  const color = async name => {
    await hit(page.locator("#filter-color"));
    await hit(page.getByRole("menuitemradio", { name, exact: true }));
  };
  try {
    page.on("pageerror", error => errors.push(error.message));
    await fixture([], ({ id: seq, method, params, peer }) => {
      const send = result => peer.send(JSON.stringify({ id: seq, result }));
      if (method === "initialize") send({ userAgent: "codex/0.177.4" });
      else if (method === "web/preferences/get") send({ colorScheme: "system", palette: "github", sessionColors: colors });
      else if (method === "web/catalogViews/owner") {
        send({ owner: "a".repeat(64), accountPrincipal: true });
        ownerChecks++;
      }
      else if (method === "thread/list") {
        const kinds = params.sourceKinds || [];
        const data = rows.filter(item => !params.archived && !params.sectionId &&
          (!params.includedThreadIds || params.includedThreadIds.includes(item.id)) &&
          (!params.cwd || item.cwd === params.cwd) &&
          (item.parentThreadId ? kinds.some(kind => kind.startsWith("subAgent")) : !kinds.length || kinds.includes("cli")));
        send({ data, nextCursor: null });
      } else if (method === "thread/turns/list") send({ data: [], nextCursor: null });
      else {
        if (["thread/start", "thread/resume", "turn/start", "turn/steer"].includes(method)) writes.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await folded(1, true);
    await filterDirectory();
    await folded(1, true);
    await expect(row(2)).toHaveCount(0);
    // The second root provides context for its child in this directory.
    await folded(4, false);
    await expect(row(5)).toBeVisible();
    await hit(toggle(4));
    await expect(row(5)).toHaveCount(0);
    await hit(toggle(1));
    await folded(2, true);
    await hit(toggle(2));
    await expect(row(3)).toBeVisible();
    await hit(page.locator("#clear-directory"));
    await folded(1, false);
    await folded(2, false);
    await folded(4, true);
    await filterDirectory();
    await folded(1, false);
    await folded(4, false);
    await hit(toggle(1));
    await query.fill("/root/notes/details");
    await folded(1, false);
    await folded(2, false);
    await expect(row(3)).toBeVisible();
    await query.fill("");
    await folded(1, true);
    await expect.poll(() => ownerChecks).toBeGreaterThan(0);
    const beforeReload = ownerChecks;
    await page.reload();
    await expect.poll(() => ownerChecks).toBeGreaterThan(beforeReload);
    await expect(page.locator("#clear-directory")).toBeVisible();
    await folded(1, true);
    await folded(4, false);
    await hit(page.locator("#clear-directory"));
    await color("Blue");
    await folded(1, true);
    await folded(4, false);
    await color("Any color");
    if (touch) await page.locator("#more-filters").selectOption("saved");
    else await hit(page.locator('#filters [data-filter="saved"]'));
    await folded(1, true);
    await expect(row(2)).toHaveCount(0);
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const [width, touch] of [[1200, false], [320, true], [390, true]]) await check(browser, width, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
