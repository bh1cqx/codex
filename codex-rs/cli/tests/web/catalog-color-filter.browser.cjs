const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function checkUnavailableColors(browser) {
  const page = await browser.newPage();
  try {
    let failPreferences;
    await fixture([], ({ peer, method, id }) => {
      if (method !== "web/preferences/get") return false;
      failPreferences = () => peer.send(JSON.stringify({
        id, error: { code: -32000, message: "Preferences unavailable" },
      }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const empty = page.locator("#list-empty");
    await empty.filter({ hasText: /^No sessions yet/ }).waitFor();
    await page.locator("#filter-color").click();
    await page.getByRole("menuitemradio", { name: "No color", exact: true }).click();
    await empty.filter({ hasText: "Loading session colors…" }).waitFor();
    failPreferences();
    await empty.filter({ hasText: "Session colors are unavailable." }).waitFor();
  } finally {
    await page.close();
  }
}

async function verify(browser, touch, indexed) {
  const ctx = await browser.newContext({
    viewport: { width: touch ? 320 : 1360, height: 800 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    const rows = Array.from({ length: 26 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      name: [8, 10].includes(i) ? "Shared notes" : `Review ${i}${i === 0 || i === 3 ? " tests" : ""}`,
      cwd: i === 2 ? "/other" : "/project",
      updatedAt: 100 - i,
      status: [0, 2, 3, 4].includes(i)
        ? { type: "active", activeFlags: ["waitingOnUserInput"] }
        : { type: "idle" },
      historyMode: "paginated",
    }));
    const ids = rows.map((row) => row.id);
    const colors = {
      [ids[0]]: "blue",
      [ids[1]]: "blue",
      [ids[2]]: "blue",
      [ids[3]]: "rose",
      [ids[25]]: "amber",
    };
    let colorStyle = "marker";
    const preferences = () => ({
      sessionColorStyle: colorStyle,
      palette: "github",
      colorScheme: "system",
      sessionColors: colors,
    });
    const peers = new Set();
    let lookupUnavailable = false;
    function assign(patch) {
      Object.assign(colors, patch);
      for (const [key, value] of Object.entries(colors))
        if (value === null) delete colors[key];
      for (const peer of peers)
        peer.send(
          JSON.stringify({
            method: "web/preferences/changed",
            params: preferences(),
          }),
        );
    }
    await fixture(ids, ({ method, params, peer, id }) => {
      if (!peers.has(peer)) {
        peers.add(peer);
        peer.onClose(() => peers.delete(peer));
      }
      let result;
      if (method === "initialize")
        result = { webCatalogOccurrenceSearch: true, userAgent: indexed ? "codex/0.174.0" : "codex/0.170.0" };
      else if (method === "web/preferences/get") result = preferences();
      else if (method === "web/preferences/update") {
        assign(params.sessionColors);
        result = preferences();
      } else if (method === "thread/search" && params.searchTerm.toLowerCase() === "shared notes") {
        result = {
          data: [8, 10].map((i) => ({ thread: rows[i], snippet: "Passage from shared notes" })),
          nextCursor: null,
        };
      } else if (method === "thread/list") {
        if (lookupUnavailable && params.includedThreadIds?.includes(ids[25])) {
          peer.send(
            JSON.stringify({
              id,
              error: { code: -32000, message: "Storage unavailable" },
            }),
          );
          return true;
        }
        const catalog = params.sourceKinds?.length
          ? []
          : params.sectionId
            ? [rows[1], rows[3], rows[4]]
            : rows;
        const source = params.includedThreadIds
          ? catalog.filter((row) => params.includedThreadIds.includes(row.id))
          : catalog;
        const start = Number(params.cursor ?? 0);
        const data = source.slice(start, start + params.limit);
        result = {
          data,
          nextCursor:
            start + data.length < source.length
              ? String(start + data.length)
              : null,
        };
      } else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(ctx);
    const page = await ctx.newPage();
    page.setDefaultTimeout(5000);
    const trigger = page.getByRole("button", {
      name: /^Filter by session color/i,
    });
    const pick = (name) =>
      page.getByRole("menuitemradio", { name, exact: true });
    const hit = (el) => (touch ? el.tap() : el.click());
    const choose = async (name) => {
      await hit(trigger);
      await hit(pick(name));
    };
    const expectIds = (indices, inbox = false) =>
      page.waitForFunction(
        ({ expected, inbox }) => {
          const selector = inbox
            ? "#inbox-list [data-inbox-thread]"
            : "#session-list .session-row";
          const found = Array.from(
            document.querySelectorAll(selector),
            (row) => (inbox ? row.dataset.inboxThread : row.dataset.threadId),
          ).sort();
          return (
            found.length === expected.length &&
            found.every((id, i) => id === expected[i])
          );
        },
        { expected: indices.map((i) => ids[i]).sort(), inbox },
      );
    const filter = (status) =>
      page.locator(`#filters [data-filter="${status}"]`);
    const count = (status) => filter(status).locator(".count").textContent();
    const query = page.locator("#query");
    const clear = page.getByRole("button", {
      name: "Clear filters and search",
    });
    await page.goto(origin + "/#token=test");
    await page.locator(".session-entry[data-pinned]").first().waitFor();
    assert.equal(await count("all"), "25");
    if (indexed) {
      const [left, right] = [ids[8], ids[10]];
      assign({ [left]: "blue", [right]: "rose" });
      const entry = page.locator(`#session-entry-${left}`);
      await entry.getByRole("img", { name: "Session color: blue" }).waitFor();
      await hit(entry.locator(".row-more"));
      await hit(page.getByRole("menuitem", { name: "Preview session", exact: true }));
      const preview = page.getByRole("dialog", { name: "Session preview" });
      const previewTitle = preview.getByRole("heading", { level: 3 });
      await previewTitle.getByRole("img", { name: "Session color: blue" }).waitFor();
      assign({ [left]: "green", [right]: "violet" });
      await previewTitle.getByRole("img", { name: "Session color: green" }).waitFor();
      assert.equal(await previewTitle.innerText(), "Shared notes");
      assign({ [left]: null });
      await previewTitle.getByRole("img").waitFor({ state: "hidden" });
      await hit(preview.getByRole("button", { name: "Close", exact: true }));

      assign({ [left]: "blue", [right]: "rose" });
      await hit(page.locator("#switch-session"));
      const finder = page.locator("#navigator[open]");
      const option = (id) => finder.locator(`#navigator-session-${id}`);
      const swatch = (id, color) => option(id).locator(`.session-color-swatch[data-color="${color}"]`);
      await swatch(left, "blue").waitFor();
      await swatch(right, "rose").waitFor();
      const cached = await option(left).elementHandle();
      assign({ [left]: null });
      await swatch(left, "blue").waitFor({ state: "hidden" });
      await page.keyboard.press("Escape");
      await finder.waitFor({ state: "hidden" });
      assign({ [left]: "blue" });
      await entry.getByRole("img", { name: "Session color: blue" }).waitFor();
      await hit(page.locator("#switch-session"));
      assert(await option(left).evaluate((node, original) => node === original, cached));
      await cached.dispose();
      await swatch(left, "blue").waitFor();
      assert.match(await option(left).getAttribute("aria-description"), /Session color: blue/);
      await finder.locator("#navigator-search").fill("shared notes");
      await finder.getByRole("button", { name: "Find matches in Shared notes" }).first().waitFor();
      await swatch(left, "blue").waitFor();
      assert.match(await option(left).getAttribute("aria-description"), /Passage from shared notes.*blue/);
      const action = finder.locator(`.navigator-result-action[data-session="${right}"]`);
      await action.focus();
      colorStyle = "background";
      assign({ [left]: "teal" });
      await swatch(left, "teal").waitFor();
      const tint = (id) => option(id).evaluate((node) => getComputedStyle(node.closest('[role="row"]')).backgroundColor);
      assert.notEqual(await tint(left), await tint(right));
      assert(await action.evaluate((node) => node === document.activeElement));
      await page.emulateMedia({ forcedColors: "active" });
      if (await page.evaluate(() => matchMedia("(forced-colors: active)").matches))
        assert.match(await swatch(right, "rose").evaluate((node) => getComputedStyle(node, "::before").content), /rose/);
      await page.emulateMedia({ forcedColors: "none" });
      assign({ [left]: null });
      await swatch(left, "teal").waitFor({ state: "hidden" });
      assert.equal(await option(left).getAttribute("aria-description"), "Passage from shared notes");
      assert(await swatch(right, "rose").isVisible());
      assert(await action.evaluate((node) => node === document.activeElement));
      if (touch) await page.keyboard.press("Escape");
      else {
        const box = await swatch(right, "rose").boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        assign({ [right]: null });
        await swatch(right, "rose").waitFor({ state: "hidden" });
        await page.mouse.up();
        await page.waitForURL((url) => url.searchParams.get("thread") === right);
        await hit(page.locator("#back"));
      }
      colorStyle = "marker";
      assign({ [right]: null });
    }
    await trigger.focus();
    await page.keyboard.press("Enter");
    assert.equal(
      await pick("All sessions").getAttribute("aria-checked"),
      "true",
    );
    await page.keyboard.press("Escape");
    assert(await trigger.evaluate((el) => el === document.activeElement));
    const uncolored = rows.slice(4, 25).map((_, i) => i + 4);
    await choose("No color");
    await expectIds(uncolored);
    assert(
      await page.locator(`#session-entry-${ids[4]}`).evaluate((node) =>
        node.hasAttribute("data-pinned"),
      ),
    );
    await hit(page.locator("#more-sessions"));
    await expectIds(uncolored);
    await page.waitForFunction(
      () => document.getElementById("more-sessions").hidden,
    );
    await choose("Any color");
    await expectIds([0, 1, 2, 3, 25]);
    if (indexed) {
      const menu = page.getByRole("menu", { name: "Session color filter" });
      const original = page.viewportSize();
      await trigger.press("ArrowDown");
      await page.keyboard.press("End");
      const violet = pick("Violet");
      const focused = () =>
        violet.evaluate((el) => el === document.activeElement);
      assert(await focused());
      await page.setViewportSize(
        touch
          ? { width: 568, height: 250 }
          : { width: original.width - 1, height: original.height - 1 },
      );
      await page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
      assert(await menu.isVisible());
      assert(await focused());
      const focusedInView = () =>
        violet.evaluate((el) => {
          const item = el.getBoundingClientRect(),
            menu = el.parentElement.getBoundingClientRect();
          return item.top >= menu.top && item.bottom <= menu.bottom + 1;
        });
      assert(
        await focusedInView(),
        "The focused color must be visible after resize",
      );
      assert.equal(
        await pick("Any color").getAttribute("aria-checked"),
        "true",
      );
      assert(
        await menu.evaluate((el) => {
          const box = el.getBoundingClientRect(),
            v = visualViewport;
          return (
            box.left >= v.offsetLeft + 3 &&
            box.top >= v.offsetTop + 3 &&
            box.right <= v.offsetLeft + v.width - 3 &&
            box.bottom <= v.offsetTop + v.height - 3
          );
        }),
      );
      for (const item of await menu.getByRole("menuitemradio").all()) {
        await item.scrollIntoViewIfNeeded();
        assert(
          await item.evaluate((el) => {
            const box = el.getBoundingClientRect();
            return el.contains(
              document.elementFromPoint(
                box.left + box.width / 2,
                box.top + box.height / 2,
              ),
            );
          }),
          `Unreachable color: ${await item.innerText()}`,
        );
      }
      await page.keyboard.press("Enter");
      await expectIds([]);
      assert.match(await trigger.getAttribute("aria-label"), /Violet/);
      await trigger.press("ArrowDown");
      assert(await focused());
      assert(
        await focusedInView(),
        "Reopening the menu must show its checked color",
      );
      await page.keyboard.press("Escape");
      await page.setViewportSize(original);
      await choose("Any color");
      await expectIds([0, 1, 2, 3, 25]);
    }
    assert(
      await clear.isVisible(),
      "A color filter can be cleared with matching sessions",
    );
    await choose("Blue");
    await expectIds([0, 1, 2]);
    if (indexed) {
      const menu = page.getByRole("menu", { name: "Session color filter" });
      const focused = (n) => n.evaluate((el) => el === document.activeElement);
      await hit(trigger);
      assert(await focused(pick("Blue")));
      await page.keyboard.press("r");
      assert(await focused(pick("Rose")));
      assert.equal(await pick("Blue").getAttribute("aria-checked"), "true");
      await page.keyboard.press("/");
      assert(await focused(query));
      assert(
        await menu.isHidden(),
        "The color menu should close when Search takes focus",
      );
      assert(
        !(await trigger.evaluate((el) =>
          el.popoverTargetElement.matches(":popover-open"),
        )),
      );
      await page.keyboard.type("Review 0");
      await expectIds([0]);
      const result = page.locator(`.session-row[data-thread-id="${ids[0]}"]`);
      assert(
        await result.evaluate((el) => {
          const b = el.getBoundingClientRect();
          return el.contains(
            document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2),
          );
        }),
      );
      await hit(result);
      await page.waitForURL((url) => url.searchParams.get("thread") === ids[0]);
      await hit(page.locator("#back"));
      assert.equal(await query.inputValue(), "Review 0");
      await query.fill("");
      await expectIds([0, 1, 2]);
      await hit(trigger);
      assert.equal(await pick("Blue").getAttribute("aria-checked"), "true");
      await hit(trigger);
      assert(await menu.isHidden());
      await hit(trigger);
      await hit(query);
      assert(await menu.isHidden());
      await hit(trigger);
      await page.keyboard.press("Tab");
      assert(await menu.isHidden());
    }
    assert.equal(await count("all"), "3");
    assert.equal(await count("attention"), "2");
    assert.equal(
      await page
        .locator(".session-entry[data-pinned] .session-row")
        .getAttribute("data-thread-id"),
      ids[1],
    );
    await page.locator("#grouping").selectOption("color");
    await page
      .locator("#session-list .group-label")
      .filter({ hasText: /^Blue$/ })
      .waitFor();
    assert.deepEqual(
      await page.locator("#session-list .group-label").allTextContents(),
      ["Pinned", "Blue"],
    );
    await hit(page.locator("#filter-directory"));
    await hit(page.getByRole("button", { name: "/project", exact: true }));
    await expectIds([0, 1]);
    await hit(filter("attention"));
    await query.fill("tests");
    await expectIds([0]);
    assert.equal(await count("all"), "2");
    assert.equal(await count("attention"), "1");
    await page.reload();
    await expectIds([0]);
    assert.equal(await query.inputValue(), "tests");
    await hit(trigger);
    assert.equal(await pick("Blue").getAttribute("aria-checked"), "true");
    await page.keyboard.press("Escape");
    await hit(page.locator("#open-decision-inbox"));
    await expectIds([0], true);
    await hit(page.locator("#inbox-close"));
    if (!touch) {
      const global = page.locator('#session-activity [data-scope="attention"]');
      assert.equal(await global.locator(".count").textContent(), "4");
      await hit(global);
      await hit(page.locator("#open-inbox-from-switcher"));
      await expectIds([0, 2, 3, 4], true);
      await hit(page.locator("#inbox-close"));
    }
    const fresh = await ctx.newPage();
    await fresh.goto(origin + "/#token=test");
    await fresh.locator(".session-entry[data-pinned]").first().waitFor();
    assert.equal(await fresh.locator(".session-row").count(), 25);
    await fresh.close();
    await query.fill("");
    await hit(filter("all"));
    await hit(page.locator("#clear-directory"));
    await expectIds([0, 1, 2]);
    const entry = page.locator(`#session-entry-${ids[1]}`);
    if (touch) await entry.locator(".row-more").tap();
    else await entry.locator(".session-row").click({ button: "right" });
    await hit(
      page
        .locator("#row-menu")
        .getByRole("menuitemradio", { name: "Rose", exact: true }),
    );
    await expectIds([0, 2]);
    assert.equal(colors[ids[1]], "rose");
    assign({ [ids[4]]: "blue", [ids[2]]: null });
    await expectIds([0, 4]);
    for (const peer of peers)
      peer.send(
        JSON.stringify({
          method: "account/updated",
          params: { reason: "workspaceRoutingReady" },
        }),
      );
    await page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
    );
    await expectIds([0, 4]);
    lookupUnavailable = indexed;
    await choose("Amber");
    const more = page.getByRole("button", { name: "Load more sessions" });
    if (indexed) {
      await page
        .getByText("Could not check older sessions for this color.", {
          exact: true,
        })
        .waitFor();
      lookupUnavailable = false;
      await hit(page.getByRole("button", { name: "Retry loading sessions" }));
    } else {
      await expectIds([]);
      await page
        .getByText("No loaded sessions match this color filter.", {
          exact: true,
        })
        .waitFor();
      await hit(more);
    }
    await expectIds([25]);
    assert(!(await more.isVisible()));
    if (indexed) {
      await page.reload();
      await expectIds([25]);
      await hit(page.locator("#select-sessions"));
      await page
        .getByRole("button", { name: "Select all", exact: true })
        .waitFor();
    }
    await choose("All sessions");
    if (indexed) {
      await expectIds(rows.slice(0, 25).map((_, i) => i));
      await page
        .getByRole("button", { name: "Select loaded", exact: true })
        .waitFor();
      await hit(more);
    }
    await expectIds(rows.map((_, i) => i));
    assert(!(await clear.isVisible()));
    await hit(filter("attention"));
    await clear.waitFor();
    await hit(clear);
    await hit(page.locator("#filter-directory"));
    await hit(page.getByRole("button", { name: "/project", exact: true }));
    await clear.waitFor();
    await choose("Blue");
    await hit(filter("attention"));
    await query.fill("tests");
    await expectIds([0]);
    await hit(clear);
    await expectIds(rows.map((_, i) => i));
    assert.equal(await query.inputValue(), "");
    assert.equal(await page.locator("#grouping").inputValue(), "color");
    assert(await filter("all").evaluate((el) => el === document.activeElement));
    assert(!(await clear.isVisible()));
    const undo = page.getByRole("button", { name: "Restore cleared filters and search", exact: true });
    await undo.waitFor();
    await hit(page.locator("#refresh"));
    await undo.waitFor();
    if (touch) await undo.tap();
    else await undo.press("Enter");
    await expectIds([0]);
    assert.equal(await query.inputValue(), "tests");
    assert.equal(await filter("attention").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#grouping").inputValue(), "color");
    assert(await clear.isVisible());
    await hit(clear);
    await query.fill("no such session");
    await expectIds([]);
    assert(await undo.isHidden());
    await hit(clear);
    await expectIds(rows.map((_, i) => i));
  } finally {
    await ctx.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    await checkUnavailableColors(browser);
    for (const touch of [false, true])
      for (const indexed of [true, false])
        await verify(browser, touch, indexed);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
