const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1150, height: 740 }, isMobile: touch, hasTouch: touch,
  });
  page.setDefaultTimeout(8000);
  const records = Array.from({ length: 36 }, (_, i) => ({
    id: "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"),
    name: (i < 10 && i !== 4 ? "Atlas report " : "Field notes ") + i,
    cwd: "/project/" + ["elm", "fir", "oak"][Math.floor(i / 12)],
    updatedAt: 1800000000 - i, source: "cli", status: { type: "idle" },
    canAcceptDirectInput: true, historyMode: "paginated",
  }));
  const ids = records.map(t => t.id), requests = [], errors = [];
  const hit = button => touch ? button.tap() : button.click();
  const rows = page.locator("#session-list .session-entry:not([hidden]):not([inert]) .session-row:not(:disabled)");
  const row = id => page.locator('.session-row[data-thread-id="' + id + '"]');
  const selected = () => rows.evaluateAll(items => items.filter(el => el.getAttribute("aria-pressed") === "true").map(el => el.dataset.threadId));
  const visible = () => rows.evaluateAll(items => items.map(el => el.dataset.threadId));
  const toolbar = page.locator("#selection-actions"), menu = page.locator("#row-menu");
  const action = menu.getByRole("menuitem", { name: /^Select range \(/ });
  const start = () => hit(page.getByRole("button", { name: "Select sessions", exact: true }));
  const clear = () => hit(page.locator("#clear-session-selection"));
  let socket;
  try {
    page.on("pageerror", err => errors.push(err.message));
    await fixture(ids, ({ peer, id, method, params }) => {
      requests.push(method);
      socket = peer;
      const reply = result => { peer.send(JSON.stringify({ id, result })); return true; };
      if (method === "web/catalogViews/owner") return reply({ owner: "a".repeat(64), accountPrincipal: true });
      if (method === "thread/list") {
        const matches = params.archived || params.sectionId || params.sourceKinds?.length ? [] : records;
        const offset = Number(params.cursor ?? 0), end = offset + Math.min(params.limit ?? 25, 25);
        return reply({ data: matches.slice(offset, end), nextCursor: end < matches.length ? String(end) : null, readStates: {} });
      }
      return false;
    })(page);
    await page.goto(origin + "/#token=test");
    await expect(rows).toHaveCount(25);
    await row(ids[24]).focus();
    await page.keyboard.press("Shift+PageDown");
    await expect.poll(selected).toEqual([ids[24]]);
    await expect(row(ids[24])).toBeFocused();
    await expect(rows).toHaveCount(25);
    await page.keyboard.press("Escape");
    await hit(page.locator("#more-sessions"));
    await expect(rows).toHaveCount(ids.length);
    const initialRequests = requests.length;
    await start();
    // Tapping the endpoints in reverse order still selects the range in list order.
    await hit(row(ids[7])); await hit(row(ids[2]));
    await hit(toolbar);
    await expect(action).toHaveAccessibleName("Select range (6 sessions)");
    await hit(action);
    await expect.poll(selected).toEqual(ids.slice(2, 8));
    await expect(toolbar).toBeFocused();
    await hit(toolbar);
    await expect(action).toHaveCount(0);
    await page.keyboard.press("Escape");
    await clear();

    await page.locator("#query").fill("Atlas report");
    await expect(rows).toHaveCount(9);
    await start(); await hit(row(ids[0])); await hit(row(ids[9]));
    await hit(toolbar);
    await expect(action).toHaveAccessibleName("Select range (9 sessions)");
    const rename = (i, name) => {
      records[i].name = name;
      socket.send(JSON.stringify({ method: "thread/name/updated", params: { threadId: ids[i], threadName: name } }));
    };
    rename(3, "Field notes 3"); rename(4, "Atlas report 4");
    await expect(row(ids[3])).toBeHidden(); await expect(row(ids[4])).toBeVisible();
    if (await menu.isVisible()) await hit(action);
    await expect.poll(selected).toEqual([ids[0], ids[9]]);
    await hit(toolbar); await hit(action);
    await expect.poll(selected).toEqual(ids.slice(0, 10).filter(id => id !== ids[3]));
    await clear();

    await page.locator("#query").fill("");
    await page.locator("#grouping").selectOption("directory");
    const fold = page.locator("#session-list .group-toggle").filter({ hasText: "fir" });
    await hit(fold);
    await expect(fold).toHaveAttribute("aria-expanded", "false");
    const expanded = await visible();
    assert.equal(expanded.length, 24);
    await start(); await hit(row(expanded[0])); await hit(row(expanded.at(-1)));
    await hit(toolbar); await expect(action).toHaveAccessibleName("Select range (24 sessions)"); await hit(action);
    await expect.poll(selected).toEqual(expanded);
    await clear();
    await hit(fold); await page.locator("#grouping").selectOption("recent");
    await expect(rows).toHaveCount(ids.length);

    const anchor = 10;
    await row(ids[anchor]).focus();
    await row(ids[anchor]).evaluate(el => el.scrollIntoView({ block: "center" }));
    async function extend(key, from) {
      const before = await rows.evaluateAll(items => {
        const pane = document.getElementById("catalog"), bar = document.getElementById("session-selection-bar");
        return { height: pane.clientHeight - bar.offsetHeight, tops: items.map(el => el.closest("li").getBoundingClientRect().top) };
      });
      await page.keyboard.press("Shift+" + key);
      const end = await rows.evaluateAll(items => items.indexOf(document.activeElement));
      const step = key === "PageDown" ? 1 : -1;
      assert((end - from) * step > 1, key + " must move keyboard focus through multiple rows");
      assert(Math.abs(before.tops[end] - before.tops[from]) <= before.height + Math.abs(before.tops[from+step] - before.tops[from]) + 2);
      if (before.tops[end + step] !== undefined)
        assert(Math.abs(before.tops[end + step] - before.tops[from]) >= before.height - 2);
      await expect.poll(selected).toEqual(ids.slice(Math.min(anchor, end), Math.max(anchor, end) + 1));
      await expect.poll(() => rows.nth(end).evaluate(el => {
        const pane = el.closest("#catalog").getBoundingClientRect(), box = el.getBoundingClientRect();
        const top = Math.max(pane.top, box.top), bottom = Math.min(pane.bottom, box.bottom);
        return bottom > top && el.contains(document.elementFromPoint(box.left + box.width / 2, (top + bottom) / 2));
      })).toBe(true);
      return end;
    }
    const down = await extend("PageDown", anchor);
    await extend("PageUp", down);
    const focused = page.locator("#session-list .session-row:focus");
    const preserved = await selected();
    assert(await focused.evaluate(el => [
      { ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true },
    ].every(modifiers => el.dispatchEvent(new KeyboardEvent("keydown", {
      key: "PageDown", shiftKey: true, bubbles: true, cancelable: true, ...modifiers,
    })))));
    assert.deepEqual(await selected(), preserved);
    await page.keyboard.press("Escape");
    await expect.poll(selected).toEqual([]);
    await page.locator("#query").fill("Field notes");
    const filtered = await visible();
    await start();
    await hit(row(filtered.at(-4)));
    await hit(row(filtered.at(-3)));
    await row(filtered.at(-3)).evaluate(el => el.scrollIntoView({ block: "center" }));
    await expect.poll(selected).toEqual(filtered.slice(-4, -2));
    if (touch) await clear();
    else await page.locator("#clear-session-selection").press("Enter");
    await expect.poll(selected).toEqual([]);
    const focusedRow = page.locator("#session-list .session-row:focus");
    await expect(focusedRow).toBeInViewport();
    const position = filtered.indexOf(await focusedRow.getAttribute("data-thread-id"));
    assert(position > 0 && position < filtered.length - 1);
    await page.keyboard.press("ArrowDown");
    await expect(row(filtered[position + 1])).toBeFocused();
    await expect.poll(selected).toEqual([]);
    assert(!requests.slice(initialRequests).some(method => [
      "thread/resume", "thread/archive", "thread/section/move", "thread/readState/update", "turn/start", "turn/steer",
    ].includes(method)));
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false, true]) await verify(browser, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
