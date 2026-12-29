const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const filters = ["all", "working", "attention", "unread", "idle", "saved"];
const ids = Array.from(
  { length: 24 },
  (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
);

async function setup(page, appearance = {}, preferenceGate, rows = ids) {
  let socket;
  const preferences = {
    colorScheme: "system",
    palette: "github",
    sessionListWidth: 480,
    sessionColors: { [ids[0]]: "blue", [ids[1]]: "rose" },
    ...appearance,
  };
  const threads = rows.map((id, i) => ({
    id,
    name: `Fixture ${i}`,
    cwd: "/project",
    updatedAt: 100 - i,
    status:
      i < 12
        ? { type: "idle" }
        : i < 16
          ? { type: "active", activeFlags: [] }
          : i < 20
            ? { type: "active", activeFlags: ["waitingOnApproval"] }
            : { type: "notLoaded" },
    historyMode: "paginated",
    canAcceptDirectInput: true,
  }));
  await fixture(ids, ({ id, method, params, peer }) => {
    socket = peer;
    let result;
    if (method === "web/preferences/get" && preferenceGate) {
      preferenceGate.then(() => peer.send(JSON.stringify({ id, result: preferences })));
      return true;
    }
    if (method === "web/preferences/get") result = preferences;
    else if (method === "web/preferences/update")
      result = Object.assign(preferences, params);
    else if (method === "thread/list") {
      const data =
        params.archived || params.sectionId || params.sourceKinds?.length
          ? []
          : threads;
      result = {
        data,
        nextCursor: null,
        readStates: Object.fromEntries(
          data.map((t, i) => [
            t.id,
            {
              revision: "fixture",
              firstUnread: i % 2 ? { type: "threadStart" } : null,
            },
          ]),
        ),
      };
    } else return false;
    peer.send(JSON.stringify({ id, result }));
    return true;
  })(page);
  return (index, status) => {
    threads[index].status = status;
    socket.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { threadId: ids[index], status },
      }),
    );
  };
}

const frame = (page) =>
  page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      ),
  );
const focused = (node) => node.evaluate((el) => el === document.activeElement);
const button = (page, value) =>
  page.locator(`#filters [data-filter="${value}"]`);
const more = (page) =>
  page.getByRole("combobox", { name: "More session filters" });

async function layout(page, drafts) {
  await frame(page);
  const state = await page.locator("#filters").evaluate((bar) => {
    const box = bar.getBoundingClientRect();
    const visible = [...bar.querySelectorAll("button, select")].filter(
      (node) => node.getClientRects().length,
    );
    const rects = visible.map((node) => node.getBoundingClientRect());
    const select = bar.querySelector("select");
    const pane = document.getElementById("catalog").getBoundingClientRect();
    return {
      onOneLine:
        box.left >= pane.left - 1 &&
        box.right <= pane.right + 1 &&
        rects.every(
          (r) =>
            r.top < rects[0].bottom &&
            r.bottom > rects[0].top &&
            r.left >= box.left - 1 &&
            r.right <= box.right + 1,
        ),
      buttons: visible
        .filter((n) => n.matches("button"))
        .map((n) => n.dataset.filter),
      options: select.getClientRects().length
        ? [...select.options]
            .filter((o) => o.value && !o.hidden && !o.disabled)
            .map((o) => o.value)
        : [],
    };
  });
  assert(
    state.onOneLine,
    "The filters must fit on one line within the catalog",
  );
  assert.deepEqual(
    [...state.buttons, ...state.options].sort(),
    [...filters, ...(drafts ? ["drafts"] : [])].sort(),
    "Each available filter has exactly one visible, operable entry",
  );
  return state;
}

async function select(page, value) {
  const tab = button(page, value);
  if (await tab.isVisible()) await tab.press("Enter");
  else {
    await more(page).focus();
    await more(page).selectOption(value);
  }
  await page.waitForFunction(
    (key) =>
      document
        .querySelector(`#filters [data-filter="${key}"]`)
        .getAttribute("aria-pressed") === "true",
    value,
  );
}

async function checkOverflowTypeahead(page, engine) {
  await select(page, "all");
  const { buttons, options } = await layout(page, true);
  assert(buttons.includes("all") && buttons.includes("working"));
  assert(options.includes("idle"));
  const picker = more(page);
  async function type(key) {
    await picker.focus();
    if (engine === "chromium") {
      await picker.press("Alt+ArrowDown");
      await page.waitForFunction(() =>
        document.getElementById("more-filters").matches(":open"),
      );
    }
    await page.keyboard.press(key);
    if (engine === "chromium") await page.keyboard.press("Enter");
    await frame(page);
  }
  for (const key of ["a", "w"]) {
    await type(key);
    assert.equal(
      await button(page, "all").getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(
      await picker.inputValue(),
      "",
      "Typing a direct status in More must leave the More label visible",
    );
    // Each letter starts a new native typeahead search.
    await page.waitForTimeout(1100);
  }
  await type("r");
  assert.equal(await button(page, "idle").getAttribute("aria-pressed"), "true");
  assert.equal(await picker.inputValue(), "idle");
}

async function checkStandaloneFilterHeight(browser) {
  const page = await browser.newPage({
    viewport: { width: 500, height: 820 },
    isMobile: false,
    hasTouch: false,
  });
  try {
    await fixture(ids.slice(0, 6))(page);
    await page.goto(`${origin}/#token=test`);
    const row = page.locator(".session-row:visible").first();
    await row.waitFor();
    const bar = page.locator("#filters");
    const height = () =>
      bar.evaluate((node) => node.getBoundingClientRect().height);
    await frame(page);
    const initial = await height();
    assert(await more(page).isHidden());
    for (const constrain of [false, true]) {
      if (constrain) {
        // Size the strip to its filters so that adding Drafts exercises More at any font width.
        await bar.evaluate((node) => {
          node.parentElement.style.maxInlineSize =
            `${Math.ceil(node.getBoundingClientRect().width) + 1}px`;
        });
        await frame(page);
        assert(await more(page).isHidden());
      }
      for (const draft of ["Unsent note", ""]) {
        await row.click();
        await page.locator("#message").fill(draft);
        await page.locator("#back").click();
        await row.waitFor();
        await frame(page);
        const count = await button(page, "drafts").locator(".count").textContent();
        assert.equal(count, draft ? "1" : "0");
        const { options } = await layout(page, Boolean(draft));
        if (draft && constrain) {
          assert(options.includes("drafts"));
          await more(page).selectOption("drafts");
          assert.equal(await page.locator(".session-row:visible").count(), 1);
          await select(page, "all");
        }
        if (!draft) assert(await more(page).isHidden());
        assert.equal(await height(), initial, "A draft must not shift the list");
      }
    }
  } finally {
    await page.close();
  }
}

async function checkLargeTextHitTargets(browser) {
  const page = await browser.newPage({
    viewport: { width: 761, height: 830 },
  });
  try {
    await setup(page, { desktopFontSizes: { other: 24 } });
    await page.goto(`${origin}/#token=test`);
    const first = page.locator(`.session-row[data-thread-id="${ids[0]}"]`);
    await first.waitFor();
    const query = page.getByRole("searchbox", {
      name: "Search loaded sessions",
    });
    const grouping = page.getByRole("combobox", { name: "Group sessions" });
    async function checkTargets(width, drafts) {
      await frame(page);
      const controls = page.locator(
        "#filters button, #more-filters, #grouping, #query",
      );
      const intercepted = await controls.evaluateAll((nodes) =>
        nodes
          .filter((n) => n.getClientRects().length)
          .flatMap((n) => {
            const b = n.getBoundingClientRect();
            return [2, b.width / 2, b.width - 2].flatMap((x) => {
              const hit = document.elementFromPoint(
                b.x + x,
                b.y + b.height / 2,
              );
              return n.contains(hit)
                ? []
                : [
                    `${n.id || n.dataset.filter} hit ${hit?.id || hit?.tagName}`,
                  ];
            });
          }),
      );
      assert.deepEqual(
        intercepted,
        [],
        "Catalog controls should own their full hit targets",
      );
      assert(
        await query.evaluate((n) => {
          const style = getComputedStyle(n);
          const ctx = document.createElement("canvas").getContext("2d");
          ctx.font = style.font;
          return (
            n.clientWidth -
              parseFloat(style.paddingLeft) -
              parseFloat(style.paddingRight) >=
            ctx.measureText(n.placeholder).width
          );
        }),
        "The search field should show its placeholder at the configured text size",
      );
      await layout(page, drafts);
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth),
        width,
      );
    }
    await checkTargets(761, false);
    for (const width of [761, 800]) {
      await page.setViewportSize({ width: 1360, height: 830 });
      await frame(page);
      await select(page, "attention");
      await page.setViewportSize({ width, height: 830 });
      await checkTargets(width, false);
      await select(page, "all");
      await first.click();
      const editor = page.locator("#message:enabled");
      await editor.fill("Unsent notes");
      await page.locator("#back").click();
      await select(page, "drafts");
      await checkTargets(width, true);
      await grouping.click();
      await page.keyboard.press("Escape");
      await grouping.selectOption("directory");
      await query.click();
      await page.keyboard.type("Fixture 0");
      assert.equal(await query.inputValue(), "Fixture 0");
      assert.equal(await page.locator(".session-row:visible").count(), 1);
      await first.click();
      await editor.fill("");
      await page.locator("#back").click();
      await query.fill("");
      await checkTargets(width, false);
    }
  } finally {
    await page.close();
  }
}

async function checkDelayedOverflowChange(page, editor) {
  const picker = page.locator("#more-filters");
  const commit = (value, clearDraft = false) =>
    picker.evaluate(
      (field, [value, clearDraft]) => {
        if (clearDraft) {
          const editor = document.getElementById("message");
          editor.value = "";
          editor.dispatchEvent(new Event("input", { bubbles: true }));
        }
        // Native pickers can deliver a queued change after its option is hidden.
        field.value = value;
        field.dispatchEvent(new Event("change", { bubbles: true }));
        return field.selectedOptions[0]?.textContent;
      },
      [value, clearDraft],
    );

  const readyLabel = await picker.locator('option[value="idle"]').textContent();
  const splitter = page.getByRole("separator", { name: "Session list width" });
  for (const active of ["all", "saved"]) {
    await select(page, active);
    const pending = await layout(page, true);
    assert(pending.options.includes("drafts"));
    if (active === "all") {
      await editor.fill("");
      assert(!(await layout(page, false)).options.includes("drafts"));
      await commit("drafts");
    } else {
      await commit("drafts", true);
    }
    await frame(page);
    assert.equal(
      await button(page, active).getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(await picker.inputValue(), active === "all" ? "" : active);

    await editor.fill("Unsent fixture note");
    await layout(page, true);
    await picker.focus();
    assert.equal(await commit("idle", true), readyLabel);
    assert(await focused(picker));
    await splitter.press("ArrowRight");
    assert((await layout(page, false)).options.includes("idle"));
    assert.equal(
      await button(page, "idle").getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(
      await picker.locator("option:checked").textContent(),
      readyLabel,
    );
    await editor.fill("Unsent fixture note");
  }

  assert((await layout(page, true)).options.includes("drafts"));
  await splitter.press("End");
  assert.equal((await layout(page, true)).options.length, 0);
  await commit("drafts");
  await frame(page);
  assert.equal(
    await button(page, "drafts").getAttribute("aria-pressed"),
    "true",
  );
  assert(await focused(splitter));

  await select(page, "all");
  await page.setViewportSize({ width: 800, height: 830 });
  assert((await layout(page, true)).options.includes("drafts"));
  await picker.focus();
  await page.setViewportSize({ width: 1360, height: 830 });
  assert.equal((await layout(page, true)).options.length, 0);
  assert(await focused(button(page, "all")));
  await commit("drafts");
  await frame(page);
  assert(await focused(button(page, "drafts")));
  await splitter.press("Home");
}

async function check(browser, mobile) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 320 : 1360, height: 830 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    await setup(page);
    await page.goto(`${origin}/#token=test`);
    const row = page.locator(`.session-row[data-thread-id="${ids[0]}"]`);
    await row.waitFor();
    const initial = await layout(page, false);
    if (!mobile) assert.equal(initial.options.length, 0);
    assert.equal(
      await button(page, "all").locator(".count").textContent(),
      "24",
    );
    await row.click();
    const editor = page.locator("#message");
    await editor.fill("Unsent fixture note");
    await page.waitForFunction(
      () =>
        document.querySelector('[data-filter="drafts"] .count').textContent ===
        "1",
    );
    if (mobile) await page.locator("#back").tap();
    else {
      const splitter = page.getByRole("separator", {
        name: "Session list width",
      });
      await splitter.press("End");
      await page.waitForFunction(
        () => document.getElementById("catalog").clientWidth > 700,
      );
      assert.equal((await layout(page, true)).options.length, 0);
      await select(page, "drafts");
      await button(page, "drafts").focus();
      await page.setViewportSize({ width: 800, height: 830 });
      await page.waitForFunction(
        () =>
          document.activeElement === document.getElementById("more-filters"),
      );
      assert.equal(await more(page).inputValue(), "drafts");
      await page.setViewportSize({ width: 1360, height: 830 });
      await page.waitForFunction(
        () => document.activeElement?.dataset.filter === "drafts",
      );
      await splitter.press("Home");
      await page.waitForFunction(
        () => document.getElementById("catalog").clientWidth < 300,
      );
      assert(await splitter.evaluate((el) => el === document.activeElement));
    }
    const narrow = await layout(page, true);
    assert(
      narrow.options.length > 0,
      "A narrow catalog offers overflow filters",
    );
    if (!mobile) {
      await checkOverflowTypeahead(page, browser.browserType().name());
      await checkDelayedOverflowChange(page, editor);
    }
    for (const value of [...filters, "drafts"]) {
      await select(page, value);
      await layout(page, true);
    }

    const color = page.getByRole("button", {
      name: /^Filter by session color/,
    });
    const other = page.locator(`.session-row[data-thread-id="${ids[1]}"]`);
    if (!mobile) {
      await select(page, "all");
      await other.click();
      await editor.fill("Another color's draft");
      await color.click();
      await page
        .getByRole("menuitemradio", { name: "Blue", exact: true })
        .click();
      await select(page, "drafts");
    }
    const query = page.locator("#query");
    await query.fill("Fixture 0");
    if (mobile) await row.tap();
    else await row.click();
    await editor.fill("");
    if (mobile) await page.locator("#back").tap();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-filter="all"]')
          .getAttribute("aria-pressed") === "true",
    );
    assert.equal(await query.inputValue(), "Fixture 0");
    assert.equal(
      await button(page, "drafts").locator(".count").textContent(),
      "0",
    );
    await layout(page, false);
    assert(await row.isVisible());
    if (!mobile) {
      assert.match(await color.getAttribute("aria-label"), /Blue/);
      await color.click();
      await page
        .getByRole("menuitemradio", { name: "All sessions", exact: true })
        .click();
      await query.fill("");
      await select(page, "drafts");
      await other.locator(".draft-marker").waitFor();
      assert(await row.isHidden());
    }
  } finally {
    await page.close();
  }
}

async function checkLateAppearance(browser) {
  const page = await browser.newPage({ viewport: { width: 1360, height: 840 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    const gate = Promise.withResolvers();
    await setup(page, { desktopFontSizes: { other: 24 } }, gate.promise, []);
    await page.goto(origin + "/#token=test");
    const all = button(page, "all");
    await all.waitFor();
    await frame(page);
    assert(await more(page).isHidden());
    await all.focus();
    gate.resolve();
    await more(page).waitFor();
    await frame(page);
    assert(await focused(all));
    assert((await layout(page, false)).options.includes("idle"));
    await select(page, "idle");
    assert(await focused(more(page)));
    assert.equal(await more(page).inputValue(), "idle");
    await page.setViewportSize({ width: 800, height: 840 });
    await frame(page);
    assert((await layout(page, false)).options.includes("idle"));
    assert(await focused(more(page)));
    assert.equal(await button(page, "idle").getAttribute("aria-pressed"), "true");
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

async function checkBatchedLayout(browser) {
  const page = await browser.newPage({ viewport: { width: 320, height: 780 } });
  try {
    await page.addInitScript(() => {
      const match = window.matchMedia.bind(window);
      window.matchMedia = (query) => {
        const media = match(query);
        if (query === "(max-width: 480px)") {
          window.filterPhoneQuery ??= media;
          return window.filterPhoneQuery;
        }
        return media;
      };
    });
    await setup(page);
    await page.goto(origin + "/#token=test");
    await button(page, "working").locator(".count").filter({ hasText: /^4$/ }).waitFor();
    await frame(page);
    const reads = await page.evaluate(async () => {
      const space = document.querySelector("#filters").parentElement;
      const rect = space.getBoundingClientRect.bind(space);
      const overflowButton = document.querySelector('#filters [data-filter="saved"]');
      const overflowRect = overflowButton.getBoundingClientRect.bind(overflowButton);
      let overflowReads = 0;
      overflowButton.getBoundingClientRect = () => { overflowReads++; return overflowRect(); };
      let count = 0;
      let changes = 0;
      const observer = new MutationObserver(records => { changes += records.length; });
      observer.observe(document.getElementById("more-filters"), {
        subtree: true, attributes: true, attributeFilter: ["hidden", "disabled"],
      });
      space.getBoundingClientRect = () => { count++; return rect(); };
      const query = window.filterPhoneQuery;
      query.dispatchEvent(new Event("change"));
      query.dispatchEvent(new Event("change"));
      await new Promise(requestAnimationFrame);
      changes += observer.takeRecords().length;
      observer.disconnect();
      delete space.getBoundingClientRect;
      delete overflowButton.getBoundingClientRect;
      return { count, changes, overflowReads, optionSizing: CSS.supports("field-sizing", "content") };
    });
    assert.equal(reads.count, 1, "Two filter layout notifications share one measurement");
    assert.equal(reads.overflowReads, 0, "A phone measures only buttons that can appear outside More");
    if (reads.optionSizing) assert.equal(reads.changes, 0, "Refitting the same width retains native options");
  } finally {
    await page.close();
  }
}

async function checkLiveStatusCounts(browser) {
  const page = await browser.newPage({
    viewport: { width: 320, height: 780 },
  });
  try {
    const status = await setup(page);
    await page.goto(origin + "/#token=test");
    const working = button(page, "working").locator(".count");
    await working.filter({ hasText: /^4$/ }).waitFor();
    await frame(page);
    await page.evaluate(() => {
      const bar = document.getElementById("filters");
      const working = bar.querySelector('button[data-filter="working"]');
      window.filterWidthsRead = 0;
      const rect = working.getBoundingClientRect.bind(working);
      working.getBoundingClientRect = () => {
        window.filterWidthsRead++;
        return rect();
      };
    });
    status(0, { type: "active", activeFlags: [] });
    await working.filter({ hasText: /^5$/ }).waitFor();
    await frame(page);
    assert.equal(
      await more(page).locator('[value="working"]').textContent(),
      "Working 5",
    );
    const firstReads = await page.evaluate(() => window.filterWidthsRead);
    if (await page.evaluate(() => CSS.supports("field-sizing", "content")))
      assert.equal(firstReads, 0);
    else assert(firstReads > 0);
    for (let i = 1; i <= 5; i++)
      status(i, { type: "active", activeFlags: [] });
    await working.filter({ hasText: /^10$/ }).waitFor();
    await frame(page);
    assert((await page.evaluate(() => window.filterWidthsRead)) > firstReads);
    await layout(page, false);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    await checkLateAppearance(browser);
    await checkBatchedLayout(browser);
    await checkLiveStatusCounts(browser);
    await checkLargeTextHitTargets(browser);
    await checkStandaloneFilterHeight(browser);
    for (const mobile of [false, true]) await check(browser, mobile);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
