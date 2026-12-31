// Real keyboard/touch events and daemon refreshes on a catalog of synthetic sessions.
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
function catalog(sidebar, unread = [], wakes = {}, preferences = {}) {
  const defs = [
    ["Atlas notes", "idle", "atlas", "Core"],
    ["Atlas rollout", "active", "atlas", "Core"],
    ["Atlas preview", "idle", "atlas", "Review"],
    ["Boreal fixes", "idle", "boreal", "Core"],
    ["Review export", "notLoaded", "boreal", "Review"],
  ];
  const threads = defs.map(([name, state, dir, model], i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    name,
    status: { type: state },
    model,
    cwd: "/work/" + dir,
    updatedAt: 100 - i,
    historyMode: "paginated",
    canAcceptDirectInput: true,
  }));
  const pinned = new Set([threads[0].id]);
  const readStates = Object.fromEntries(
    unread.map((i) => [
      threads[i].id,
      { revision: "pending", firstUnread: { type: "threadStart" } },
    ]),
  );
  let receiptWrites = 0;
  let socket;
  let heldList;
  return {
    holdNextList() {
      heldList = Promise.withResolvers();
      return heldList.promise;
    },
    setPreferences(preferences) {
      socket.send(
        JSON.stringify({
          method: "web/preferences/changed",
          params: { colorScheme: "system", palette: "github", ...preferences },
        }),
      );
    },
    readElsewhere(index) {
      const threadId = threads[index].id;
      const readState = { revision: "seen", firstUnread: null };
      readStates[threadId] = readState;
      socket.send(
        JSON.stringify({
          method: "thread/readState/changed",
          params: { threadId, readState },
        }),
      );
    },
    get receiptWrites() {
      return receiptWrites;
    },
    status(index, status) {
      const row = threads[index];
      row.status = status;
      socket.send(
        JSON.stringify({
          method: "thread/status/changed",
          params: { threadId: row.id, status },
        }),
      );
    },
    threads,
    pinned,
    setup: fixture(
      threads.map((t) => t.id),
      ({ id, peer, method, params }) => {
        socket = peer;
        if (method === "thread/readState/update") receiptWrites++;
        if (method === "web/scheduledWakes") {
          peer.send(JSON.stringify({ id, result: { wakes } }));
          return true;
        }
        if (
          (sidebar || Object.keys(preferences).length) &&
          method === "web/preferences/get"
        ) {
          peer.send(
            JSON.stringify({
              id,
              result: {
                colorScheme: "dark",
                palette: "codex",
                sessionListWidth: sidebar,
                ...preferences,
              },
            }),
          );
          return true;
        }
        if (method !== "thread/list") return false;
        const rows = params.sectionId
          ? threads.filter((row) => pinned.has(row.id))
          : threads;
        const reply = () => peer.send(
          JSON.stringify({
            id,
            result: {
              data: params.sourceKinds?.length ? [] : rows,
              readStates,
              nextCursor: null,
            },
          }),
        );
        if (heldList && !params.sectionId && !params.sourceKinds?.length) {
          heldList.resolve(reply);
          heldList = null;
        } else reply();
        return true;
      },
    ),
  };
}
async function assertGroups(page, expected) {
  await page.waitForFunction((groups) => {
    const headings = [
      ...document.querySelectorAll("#session-list h2 button.group-toggle"),
    ];
    return (
      headings.length === Object.keys(groups).length &&
      headings.every((h) => {
        const label = h.querySelector(".group-label")?.textContent;
        return (
          label &&
          Object.hasOwn(groups, label) &&
          Number(h.querySelector(".group-count")?.textContent.trim()) ===
            groups[label]
        );
      })
    );
  }, expected);
  const controls = await page
    .locator("#session-list h2 button.group-toggle")
    .evaluateAll((buttons) =>
      buttons.map((button) => {
        const ids = (button.getAttribute("aria-controls") || "")
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        return {
          count: Number(button.querySelector(".group-count").textContent),
          ids,
          match: ids.every((id) => {
            const row = document.getElementById(id);
            return (
              row?.classList.contains("session-entry") &&
              row.hidden === (button.getAttribute("aria-expanded") === "false")
            );
          }),
        };
      }),
    );
  for (const group of controls) {
    assert.equal(new Set(group.ids).size, group.count);
    assert(group.match);
  }
}
const toggle = (page, label) =>
  page.locator("#session-list h2 button.group-toggle").filter({
    has: page
      .locator(".group-label")
      .filter({ hasText: new RegExp("^" + label + "$") }),
  });

async function verifyBranchLabels(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1360, height: 800 },
    hasTouch: touch, isMobile: touch,
  });
  try {
    const host = catalog(0, [], {}, {
      mobileFontSizes: { other: 24 }, desktopFontSizes: { other: 24 },
    });
    const regional = (region) => `feature/customer-reconciliation/weekly-ledger/${region}/settlement-rollout`;
    const east = regional("aa-east-1"), west = regional("bb-west-1");
    const rtl = "إصلاح/تحديث-مطوّل-لسجل-طلبات-المنطقة/شرق/تسوية-السجلات";
    for (const [index, branch] of ["pinned-source", east, west, "Pinned", rtl].entries())
      host.threads[index].gitInfo = { branch };
    host.threads.push({
      ...host.threads[3],
      id: "00000000-0000-4000-8000-000000000006",
      gitInfo: { branch: "topic/Pinned" },
    });
    await host.setup(page);
    await page.goto(origin + "/#token=test");
    const grouping = page.locator("#grouping");
    await grouping.selectOption("branch");
    const buttons = page.locator("#session-list .group-toggle");
    const pinned = buttons.filter({ has: page.locator('.group-label', { hasText: /^Pinned$/ }) });
    await pinned.waitFor();
    const literal = buttons.filter({ hasText: "Pinned (Git branch)" });
    assert.equal(await pinned.getAttribute("data-group"), "pinned");
    assert.equal(await literal.getAttribute("data-group"), "branch/Pinned");
    assert.equal(
      await buttons.filter({ hasText: "topic/Pinned" }).getAttribute("data-group"),
      "branch/topic/Pinned",
    );
    for (const [name, region] of [[east, "aa-east-1"], [west, "bb-west-1"]]) {
      const button = buttons.filter({ hasText: name });
      assert.equal(await button.getAttribute("title"), name);
      assert.ok(await button.evaluate((node, region) => {
        const label = node.querySelector(".group-label");
        const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const text = walker.currentNode;
          const start = text.data.indexOf(region);
          if (start < 0) continue;
          const range = new Range();
          range.setStart(text, start);
          range.setEnd(text, start + region.length);
          const glyph = range.getBoundingClientRect();
          const box = text.parentElement.getBoundingClientRect();
          return glyph.width > 0 && glyph.left >= box.left - 1 && glyph.right <= box.right + 1 &&
            glyph.right <= label.getBoundingClientRect().right + 1;
        }
        return false;
      }, region), `The branch header clipped ${region}`);
    }
    await grouping.selectOption("jump");
    const input = page.locator("#navigator-search");
    await input.fill("Pinned");
    const options = page.locator("#navigator-list .group-option strong");
    await options.first().waitFor();
    assert.deepEqual(await options.allTextContents(), [
      "Pinned", "Pinned (Git branch)", "topic/Pinned",
    ]);
    for (const [query, names] of [
      ["settlement-rollout", [east, west]], ["تسوية-السجلات", [rtl]],
    ]) {
      await input.fill(query);
      assert.deepEqual((await options.allTextContents()).sort(), names.sort());
      assert.ok(await options.evaluateAll((labels) => labels.every((label) =>
        label.scrollWidth <= label.clientWidth + 1 &&
        label.scrollHeight <= label.clientHeight + 1,
      )), "Jump to group must show the entire matching branch");
    }
    await input.fill("bb-west-1");
    assert.deepEqual(await options.allTextContents(), [west]);
    await input.press("Enter");
    await buttons.filter({ hasText: west }).and(page.locator(":focus")).waitFor();
    const westHeading = buttons.filter({ hasText: west });
    const query = page.locator("#query");
    await query.fill("bb-west-1");
    await westHeading.locator(".branch-label-tail").waitFor({ state: "detached" });
    await query.fill("settlement-rollout");
    await westHeading.locator(".branch-label-tail").waitFor();
    host.threads[1].gitInfo = { branch: regional("bb-east-1") };
    await page.locator("#refresh").click();
    const eastHeading = buttons.filter({ hasText: regional("bb-east-1") });
    await eastHeading.waitFor();
    assert.equal(await eastHeading.locator(".branch-label-tail").textContent(), "east-1/settlement-rollout");
    assert.equal(await westHeading.locator(".branch-label-tail").textContent(), "west-1/settlement-rollout");
    await query.fill("");
    if (!touch) {
      const row = page.locator(`#session-entry-${host.threads[0].id} .row-more`);
      const pending = host.holdNextList();
      await page.locator("#refresh").click();
      const finish = await pending;
      await row.scrollIntoViewIfNeeded();
      const old = await row.elementHandle();
      const box = await row.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      host.threads[0].gitInfo = { branch: "pinned-target" };
      finish();
      await page.getByRole("img", { name: "Recorded Git branch: pinned-target" }).waitFor();
      assert.ok(await old.evaluate((button) => button.isConnected));
      await page.mouse.up();
      await page.locator("#row-menu:not([hidden])").waitFor();
    }
  } finally {
    await page.close();
  }
}

async function verifyDayGroups(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 800 },
    hasTouch: phone,
    isMobile: phone,
    timezoneId: phone ? "Asia/Tokyo" : "America/Los_Angeles",
    locale: "en-US",
  });
  const seconds = (local) =>
    Date.parse(local + (phone ? "+09:00" : "-08:00")) / 1000;
  try {
    const now = seconds("2026-12-31T23:59:00");
    await page.clock.install({ time: new Date(now * 1000) });
    const host = catalog();
    const [pinned, receipt, morning, older, lastYear] = host.threads;
    pinned.updatedAt = morning.updatedAt = seconds("2026-12-31T00:01:00");
    morning.status = { type: "active", activeFlags: ["waitingOnUserInput"] };
    receipt.updatedAt = lastYear.updatedAt = seconds("2025-11-05T12:00:00");
    receipt.recencyAt = now - 60;
    older.updatedAt = seconds("2026-12-30T23:59:59");
    host.threads.push({
      ...lastYear,
      id: "00000000-0000-4000-8000-000000000006",
      name: "Undated session",
      recencyAt: Number.MAX_SAFE_INTEGER,
    });
    await host.setup(page);
    await page.goto(origin + "/#token=test");
    const grouping = page.locator("#grouping");
    assert.equal(await grouping.inputValue(), "recent");
    await grouping.selectOption("day");
    const before = {
      Pinned: 1,
      "Today · Dec 31": 2,
      "Yesterday · Dec 30": 1,
      "Nov 5, 2025": 1,
      "Unknown date": 1,
    };
    await assertGroups(page, before);
    assert.deepEqual(
      await page.locator("#session-list .group-label").allTextContents(),
      Object.keys(before),
    );
    const today = toggle(page, "Today · Dec 31");
    await today.click();
    const key = await today.getAttribute("data-group");
    const row = page.locator(`[data-thread-id="${receipt.id}"].session-row`);
    await row.waitFor({ state: "hidden" });
    await page.clock.fastForward(120_000);
    const yesterday = toggle(page, "Yesterday · Dec 31, 2026");
    await yesterday.waitFor();
    assert.equal(await yesterday.getAttribute("data-group"), key);
    assert.equal(await yesterday.getAttribute("aria-expanded"), "false");
    if (phone) {
      host.setPreferences({ mobileFontSizes: { other: 24 } });
      await page.waitForFunction(
        () => getComputedStyle(document.querySelector(".group-label")).fontSize === "24px",
      );
      assert(
        await yesterday.locator(".group-label").evaluate(
          (label) => label.scrollWidth <= label.clientWidth + 1,
        ),
        "The full date fits beside the count with a waiting badge",
      );
    }
    await grouping.selectOption("jump");
    await page.locator("#navigator-search").fill("Dec 30");
    const result = page.locator("#navigator-list .navigator-option").filter({
      hasText: "Dec 30, 2026",
    });
    if (phone) await result.tap();
    else await page.locator("#navigator-search").press("Enter");
    await page.locator("#session-list .group-toggle:focus").filter({
      hasText: "Dec 30, 2026",
    }).waitFor();
    receipt.recencyAt = now + 90;
    await page.locator("#refresh").click();
    await assertGroups(page, {
      Pinned: 1,
      "Today · Jan 1": 1,
      "Yesterday · Dec 31, 2026": 1,
      "Dec 30, 2026": 1,
      "Nov 5, 2025": 1,
      "Unknown date": 1,
    });
    await row.waitFor();
    assert.equal(await yesterday.getAttribute("aria-expanded"), "false");
  } finally {
    await page.close();
  }
}

async function verify(browser, touch) {
  const ctx = await browser.newContext({
    viewport: { width: touch ? 320 : 1360, height: touch ? 720 : 820 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    const host = catalog(0, [0, 1, 4]);
    const { threads, pinned, setup } = host;
    for (const i of [0, 1, 2])
      threads[i].gitInfo = { branch: "feature/ledger" };
    threads[3].gitInfo = { branch: "feature/Ledger" };
    threads[4].gitInfo = { sha: "a".repeat(40), branch: "HEAD" };
    const page = await ctx.newPage();
    await setup(page);
    await page.goto(origin + "/#token=test");
    const row = (i) =>
      page.locator(`.session-row[data-thread-id="${threads[i].id}"]`);
    const group = page.locator("#grouping");
    await assertGroups(page, { Pinned: 1, Recent: 4 });
    const unread = page.locator('#filters [data-filter="unread"]');
    const more = page.locator("#more-filters");
    if (touch) await more.selectOption("unread");
    else await unread.click();
    await assertGroups(page, { Pinned: 1, Recent: 2 });
    await group.selectOption("status");
    await assertGroups(page, { Pinned: 1, Working: 1, Inactive: 1 });
    await page.locator("#query").fill("Atlas");
    await assertGroups(page, { Pinned: 1, Working: 1 });
    assert.equal(await unread.locator(".count").textContent(), "3");
    host.readElsewhere(0);
    await assertGroups(page, { Working: 1 });
    assert.equal(await unread.locator(".count").textContent(), "2");
    if (touch)
      assert.equal(
        await more.locator("option:checked").textContent(),
        "Unread 2",
      );
    host.readElsewhere(1);
    await page.locator("#list-empty").waitFor();
    assert.equal(await unread.locator(".count").textContent(), "1");
    host.readElsewhere(4);
    await unread
      .locator(".count")
      .filter({ hasText: /^0$/ })
      .waitFor({ state: "attached" });
    assert.equal(await unread.getAttribute("aria-pressed"), "true");
    assert.equal(host.receiptWrites, 0);
    await page.locator("#query").fill("");
    await group.selectOption("recent");
    await page.locator('#filters [data-filter="all"]').click();
    await assertGroups(page, { Pinned: 1, Recent: 4 });
    const pinnedHeading = toggle(page, "Pinned");
    await pinnedHeading.focus();
    await pinnedHeading.press("ArrowDown");
    assert(await row(0).evaluate(el => el === document.activeElement));
    await page.keyboard.press("ArrowUp");
    assert(await pinnedHeading.evaluate(el => el === document.activeElement));
    if (touch) await pinnedHeading.tap();
    else await page.keyboard.press("Enter");
    await row(0).waitFor({ state: "hidden" });
    assert.equal(await pinnedHeading.getAttribute("aria-expanded"), "false");
    assert(await row(1).isVisible());
    await pinnedHeading.focus();
    await page.keyboard.press("ArrowDown");
    assert(
      await toggle(page, "Recent").evaluate(
        (el) => el === document.activeElement,
      ),
    );
    await page.keyboard.press("ArrowDown");
    assert(await row(1).evaluate((el) => el === document.activeElement));
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    assert(await pinnedHeading.evaluate((el) => el === document.activeElement));
    await page.locator("#refresh").click();
    await assertGroups(page, { Pinned: 1, Recent: 4 });
    assert(!(await row(0).isVisible()));
    if (touch) await pinnedHeading.tap();
    else await pinnedHeading.press("Space");
    await row(0).waitFor();
    await group.selectOption("status");
    await assertGroups(page, { Pinned: 1, Working: 1, Ready: 2, Inactive: 1 });
    const ready = toggle(page, "Ready");
    if (touch) await ready.tap();
    else await ready.press("Enter");
    await row(2).waitFor({ state: "hidden" });
    await row(3).waitFor({ state: "hidden" });
    await page.locator("#query").fill("Atlas");
    await assertGroups(page, { Pinned: 1, Working: 1, Ready: 1 });
    await row(2).waitFor();
    assert.equal(await ready.getAttribute("aria-expanded"), "true");
    // Search disclosure changes apply to this search, not the remembered unfiltered list.
    await ready.click();
    await row(2).waitFor({ state: "hidden" });
    await ready.click();
    await row(2).waitFor();
    await page.locator("#query").fill("");
    await assertGroups(page, { Pinned: 1, Working: 1, Ready: 2, Inactive: 1 });
    await row(2).waitFor({ state: "hidden" });
    await group.selectOption("model");
    await assertGroups(page, { Pinned: 1, Core: 2, Review: 2 });
    await group.selectOption("branch");
    await assertGroups(page, {
      Pinned: 1,
      "feature/ledger": 2,
      "feature/Ledger": 1,
      "No recorded branch": 1,
    });
    assert(await row(0).locator(".row-branch").isVisible());
    assert(await row(1).locator(".row-branch").isHidden());
    const branch = toggle(page, "feature/ledger");
    await branch.click();
    await row(1).waitFor({ state: "hidden" });
    assert(await row(0).isVisible() && await row(3).isVisible());
    threads[2].gitInfo = { branch: "release/ledger" };
    await page.locator("#refresh").click();
    await assertGroups(page, {
      Pinned: 1,
      "feature/ledger": 1,
      "feature/Ledger": 1,
      "release/ledger": 1,
      "No recorded branch": 1,
    });
    assert.equal(await branch.getAttribute("aria-expanded"), "false");
    assert(await row(2).isVisible());
    await page.locator("#query").fill("ledger");
    const match = row(2).locator(".snippet-line").filter({ hasText: "Branch" });
    assert.equal(await match.getAttribute("title"), "release/ledger");
    threads[2].gitInfo = { branch: "fix/ledger" };
    await page.locator("#refresh").click();
    await toggle(page, "fix/ledger").waitFor();
    assert.equal(await match.getAttribute("title"), "fix/ledger");
    assert.equal(await match.locator("mark").textContent(), "ledger");
    await page.locator("#query").fill("");
    await group.selectOption("status");
    await row(2).waitFor({ state: "hidden" });
    assert.equal(await ready.getAttribute("aria-expanded"), "false");
    // A later poll changes a collapsed group's population while the header stays interactive.
    threads[1].status = { type: "idle" };
    await page.locator("#refresh").click();
    await assertGroups(page, { Pinned: 1, Ready: 3, Inactive: 1 });
    await row(1).waitFor({ state: "hidden" });
    await ready.focus();
    await page.keyboard.press("Space");
    await row(1).waitFor();
    assert.equal(await ready.getAttribute("aria-expanded"), "true");
    assert(await ready.evaluate((x) => x === document.activeElement));
    if (touch) await page.locator("#more-filters").selectOption("saved");
    else await page.locator('#filters [data-filter="saved"]').click();
    await assertGroups(page, { Inactive: 1 });
    await page.locator('#filters [data-filter="all"]').click();
    await group.selectOption("directory");
    await assertGroups(page, {
      Pinned: 1,
      atlas: 2,
      boreal: 2,
    });
    await group.selectOption("project");
    await assertGroups(page, {
      Pinned: 1,
      atlas: 2,
      boreal: 2,
    });
    const colors = {
      [threads[0].id]: "violet",
      [threads[1].id]: "blue",
      [threads[3].id]: "rose",
    };
    host.setPreferences({ sessionColors: colors });
    await group.selectOption("color");
    await assertGroups(page, {
      "Pinned": 1,
      "Blue": 1,
      "Rose": 1,
      "No color": 2,
    });
    assert.deepEqual(await page.locator(".group-label").allTextContents(), [
      "Pinned",
      "Blue",
      "Rose",
      "No color",
    ]);
    assert.equal(
      await toggle(page, "Blue")
        .locator(".session-color-swatch")
        .getAttribute("data-color"),
      "blue",
    );
    await toggle(page, "Blue").click();
    await row(1).waitFor({ state: "hidden" });
    await page.locator("#query").fill("Atlas");
    await assertGroups(page, { "Pinned": 1, "Blue": 1, "No color": 1 });
    await row(1).waitFor();
    host.setPreferences({
      sessionColors: { ...colors, [threads[2].id]: "blue" },
    });
    await assertGroups(page, { Pinned: 1, Blue: 2 });
    await page.locator("#query").fill("");
    await assertGroups(page, {
      "Pinned": 1,
      "Blue": 2,
      "Rose": 1,
      "No color": 1,
    });
    await row(2).waitFor({ state: "hidden" });
    await row(1).waitFor({ state: "hidden" });
    pinned.clear();
    await page.locator("#refresh").click();
    await group.selectOption("recent");
    await assertGroups(page, {});
    assert.equal(await page.locator("#session-list .session-row").count(), 5);
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );
  } finally {
    await ctx.close();
  }
}
async function verifyAllGroupFolds(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1360, height: 800 },
    hasTouch: touch,
    isMobile: touch,
  });
  try {
    const host = catalog(0);
    await host.setup(page);
    await page.goto(origin + "/#token=test");
    const grouping = page.locator("#grouping");
    const list = page.locator("#session-list");
    const query = page.locator("#query");
    const rows = list.locator(".session-entry:not([hidden]) .session-row");
    const available = () =>
      grouping.locator("option").evaluateAll((options) =>
        options
          .filter(
            (option) =>
              !option.disabled &&
              !option.hidden &&
              ["collapse", "expand"].includes(option.value),
          )
          .map((o) => o.textContent.trim()),
      );
    const act = async (value) => {
      await grouping.focus();
      await grouping.selectOption(value);
      assert.equal(await grouping.inputValue(), "directory");
      assert(await grouping.evaluate((n) => n === document.activeElement));
    };
    await grouping.selectOption("directory");
    await assertGroups(page, { Pinned: 1, atlas: 2, boreal: 2 });
    assert.deepEqual(await available(), ["Collapse all groups"]);
    await toggle(page, "boreal").click();
    assert.deepEqual(await available(), [
      "Collapse all groups",
      "Expand all groups",
    ]);
    await page.locator("#select-sessions").click();
    await rows.first().press("Space");
    await rows.nth(1).press("Space");
    const selected = list.locator(".session-entry[data-selected]");
    assert.equal(await selected.count(), 2);
    await act("collapse");
    assert.equal(await selected.count(), 0);
    assert.equal(await rows.count(), 0);
    assert.deepEqual(await available(), ["Expand all groups"]);
    await query.fill("Atlas");
    await assertGroups(page, { Pinned: 1, atlas: 2 });
    assert.equal(await rows.count(), 3);
    await act("collapse");
    await page.reload();
    await assertGroups(page, { Pinned: 1, atlas: 2 });
    assert.equal(await rows.count(), 0);
    await act("expand");
    assert.equal(await rows.count(), 3);
    await query.fill("");
    await assertGroups(page, { Pinned: 1, atlas: 2, boreal: 2 });
    assert.equal(await rows.count(), 0);
    await act("expand");
    assert.equal(await rows.count(), 5);
    assert.equal(await selected.count(), 0);
    assert.deepEqual([...host.pinned], [host.threads[0].id]);
    assert.equal(host.receiptWrites, 0);
    await query.fill("Boreal fixes");
    await assertGroups(page, { boreal: 1 });
    assert.deepEqual(await available(), []);
  } finally {
    await page.close();
  }
}

async function verifyFilteredFolds(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1360, height: 820 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    const host = catalog(0, [0]);
    const [first, second] = host.threads;
    host.pinned.add(second.id);
    await host.setup(page);
    await page.goto(origin + "/#token=test");
    const row = page.locator(`.session-row[data-thread-id="${first.id}"]`);
    const heading = toggle(page, "Pinned");
    const hit = (node) => (touch ? node.tap() : node.click());
    const status = (flags) => ({ type: "active", activeFlags: flags });
    await row.waitFor();
    await hit(heading);
    host.status(0, status(["waitingOnUserInput"]));
    await hit(page.locator('#filters [data-filter="attention"]'));
    await assertGroups(page, { Pinned: 1 });
    assert.equal(await heading.getAttribute("aria-expanded"), "true");
    await row.getByText("Needs input", { exact: true }).waitFor();
    await hit(heading);
    host.status(1, status(["waitingOnApproval"]));
    await assertGroups(page, { Pinned: 2 });
    assert.equal(await heading.getAttribute("aria-expanded"), "false");
    await page.reload();
    await assertGroups(page, { Pinned: 2 });
    assert.equal(await heading.getAttribute("aria-expanded"), "false");
    if (touch) await page.locator("#more-filters").selectOption("unread");
    else await hit(page.locator('#filters [data-filter="unread"]'));
    await assertGroups(page, { Pinned: 1 });
    await row.waitFor();
    await hit(page.locator("#reset-catalog-filters"));
    await assertGroups(page, { Pinned: 2, Recent: 3 });
    assert.equal(await heading.getAttribute("aria-expanded"), "false");

    await page.addInitScript(() => {
      const key = "codex-web-catalog-view";
      sessionStorage.setItem(
        key,
        JSON.stringify({
          query: "Atlas",
          collapsed: ["pinned"],
          collapsedSearch: ["recent"],
        }),
      );
    });
    await page.reload();
    await assertGroups(page, { Pinned: 2, Recent: 1 });
    assert.equal(await heading.getAttribute("aria-expanded"), "true");
    assert.equal(
      await toggle(page, "Recent").getAttribute("aria-expanded"),
      "false",
    );
    const query = page.locator("#query"),
      recent = toggle(page, "Recent");
    const focused = (node) =>
      node.evaluate((el) => el === document.activeElement);
    await heading.press("Space");
    await query.press("ArrowDown");
    assert(await focused(heading));
    await query.press("ArrowUp");
    assert(await focused(recent));
    assert.equal(await heading.getAttribute("aria-expanded"), "false");
    assert.equal(await recent.getAttribute("aria-expanded"), "false");
    await query.focus();
    await page.keyboard.down("Enter");
    await row.waitFor();
    assert(await focused(row));
    await page.keyboard.down("Enter");
    await recent.focus();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    assert.equal(await heading.getAttribute("aria-expanded"), "true");
    assert.equal(await recent.getAttribute("aria-expanded"), "false");
    assert(!new URL(page.url()).searchParams.has("thread"));
    assert(await page.locator("#navigator").isHidden());
    await query.press("ArrowDown");
    assert(await focused(row));
    await hit(page.locator("#reset-catalog-filters"));
    await assertGroups(page, { Pinned: 2, Recent: 3 });
    assert.equal(await heading.getAttribute("aria-expanded"), "false");
    assert.equal(
      await toggle(page, "Recent").getAttribute("aria-expanded"),
      "true",
    );
    await recent.press("Space");
    await query.press("ArrowDown");
    assert(await focused(heading));
    await query.press("ArrowUp");
    assert(await focused(recent));
    await query.press("Enter");
    assert(await focused(query));
    assert.equal(await heading.getAttribute("aria-expanded"), "false");
    assert.equal(await recent.getAttribute("aria-expanded"), "false");
  } finally {
    await page.close();
  }
}
async function verifyCollapsedWaiting(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 320 : 1360, height: 820 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    const host = catalog(0, [0, 1, 3]);
    await host.setup(page);
    await page.goto(`${origin}/#token=test`);
    await assertGroups(page, { Pinned: 1, Recent: 4 });
    const recent = toggle(page, "Recent");
    const waiting = (n) => recent.getByText(`${n} waiting`, { exact: true });
    const accessible = (n) =>
      page.getByRole("button", {
        name: new RegExp(
          `^Recent, 4 sessions.*${n} waiting for input or approval$`,
        ),
      });
    const focused = () =>
      recent.evaluate((el) => el === document.activeElement);
    const status = (i, ...flags) =>
      host.status(i, { type: "active", activeFlags: flags });
    await (touch ? recent.tap() : recent.press("Enter"));
    await recent.focus();
    status(0, "waitingOnApproval");
    status(1, "waitingOnUserInput", "waitingOnApproval");
    status(2, "waitingOnApproval");
    host.status(3, { type: "systemError" });
    await waiting(2).waitFor();
    await accessible(2).waitFor();
    assert.equal(await recent.locator(".group-count").innerText(), "4");
    assert(await focused());
    await recent.press("Space");
    assert.equal(await recent.getAttribute("aria-expanded"), "true");
    assert(await waiting(2).isHidden());
    assert(!/waiting/.test(await recent.ariaSnapshot()));
    await recent.press("Space");
    await waiting(2).waitFor();
    host.status(1, { type: "idle" });
    await waiting(1).waitFor();
    await accessible(1).waitFor();
    assert(await focused());
    host.status(2, { type: "idle" });
    await waiting(1).waitFor({ state: "hidden" });
    await page
      .getByRole("button", { name: "Recent, 4 sessions", exact: true })
      .waitFor();
    assert(await focused());
    status(1, "waitingOnUserInput");
    status(2, "waitingOnApproval");
    if (touch) await page.locator("#more-filters").selectOption("unread");
    else await page.locator('[data-filter="unread"]').click();
    await assertGroups(page, { Pinned: 1, Recent: 2 });
    await (touch ? recent.tap() : recent.press("Enter"));
    await waiting(1).waitFor();
    assert.match(
      await recent.ariaSnapshot(),
      /Recent, 2 sessions.*1 waiting for input or approval/,
    );
    assert.equal(host.receiptWrites, 0);
  } finally {
    await page.close();
  }
}
async function checkLargeFilterCounts(browser) {
  const page = await browser.newPage({
    viewport: { width: 320, height: 820 },
    hasTouch: true,
    isMobile: true,
  });
  try {
    const template = catalog().threads[0];
    const statuses = [
      { type: "active", activeFlags: [] },
      { type: "active", activeFlags: ["waitingOnApproval"] },
      { type: "notLoaded" },
    ];
    const rows = Array.from({ length: 315 }, (_, i) => ({
      ...template,
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      status: statuses[i % statuses.length],
    }));
    const unread = {
      revision: "pending",
      firstUnread: { type: "threadStart" },
    };
    await fixture([], ({ id, method, params, peer }) => {
      if (method !== "thread/list") return false;
      const start = Number(params.cursor ?? 0),
        end = start + params.limit;
      const data = params.sourceKinds?.length ? [] : rows.slice(start, end);
      const readStates = Object.fromEntries(data.map((r) => [r.id, unread]));
      const nextCursor = data.length && end < rows.length ? String(end) : null;
      peer.send(
        JSON.stringify({ id, result: { data, readStates, nextCursor } }),
      );
      return true;
    })(page);
    await page.goto(`${origin}/#token=test`);
    await page
      .locator('[data-filter="all"] .count')
      .filter({ hasText: /^315$/ })
      .waitFor();
    for (const [value, label] of [
      ["saved", "Inactive 105"],
      ["unread", "Unread 315"],
    ]) {
      const more = page.getByRole("combobox", { name: "More session filters" });
      await more.selectOption(value);
      assert.equal(await more.locator("option:checked").textContent(), label);
      const geometry = await more.evaluate((select) => {
        const group = select.parentElement;
        const width = select.getBoundingClientRect().width;
        const fits = group.scrollWidth <= group.clientWidth + 1;
        select.style.position = "absolute";
        const preferred = select.getBoundingClientRect().width;
        select.style.removeProperty("position");
        return { width, preferred, fits };
      });
      assert(
        geometry.fits && geometry.width >= geometry.preferred - 1,
        JSON.stringify(geometry),
      );
    }
  } finally {
    await page.close();
  }
}
async function verifyStatusLabels(browser) {
  const page = await browser.newPage({ viewport: { width: 800, height: 830 } });
  try {
    const wakes = {};
    const host = catalog(360, [], wakes, { desktopFontSizes: { other: 24 } });
    const [pinned, working, input, approval, scheduled] = host.threads;
    input.status = { type: "active", activeFlags: ["waitingOnUserInput"] };
    approval.status = { type: "active", activeFlags: ["waitingOnApproval"] };
    await host.setup(page);
    await page.goto(origin + "/#token=test");
    const entry = (thread) => page.locator(`#session-entry-${thread.id}`);
    async function check(thread) {
      const row = entry(thread);
      const badge = row.locator(".pill");
      await badge.evaluate((node) => node.scrollIntoView({ block: "center" }));
      const fits = await badge.evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(node);
        return [...text.getClientRects()].every((r) => {
          if (!r.width) return true;
          const y = r.top + r.height / 2;
          return (
            r.left >= bounds.left - 1 &&
            r.right <= bounds.right + 1 &&
            [r.left + 1, r.right - 1].every((x) =>
              node.contains(document.elementFromPoint(x, y)),
            )
          );
        });
      });
      assert(fits, `${await badge.innerText()} should fit inside its badge`);
      const aligned = await row.evaluate((entry) => {
        const headings = document.querySelector(".column-labels").children;
        return [
          [entry.querySelector(".row-time"), headings[2]],
          [entry.querySelector(".pill"), headings[3]],
        ].every(([cell, heading]) => {
          const left = cell.getBoundingClientRect().left;
          return Math.abs(left - heading.getBoundingClientRect().left) <= 1;
        });
      });
      assert(aligned, "Last active and Status should line up with their headings");
      const more = row.locator(".row-more");
      await more.click();
      await page.getByRole("menu").getByRole("menuitem").first().waitFor();
      await page.keyboard.press("Escape");
    }
    await entry(working).waitFor();
    assert(
      await page.locator("#session-preview-heading").evaluate((heading) => {
        const label = document.createRange();
        label.selectNodeContents(heading);
        return label.getClientRects().length === 1;
      }),
      "The preview heading should fit on a single line at larger text sizes",
    );
    for (const thread of [pinned, working, input, approval]) await check(thread);
    wakes[scheduled.id] = { atMs: Date.now() + 90 * 86400000, check: true };
    await page.locator("#refresh").click();
    await entry(scheduled).locator(".pill.scheduled").waitFor();
    await check(scheduled);
  } finally {
    await page.close();
  }
}

async function verifySplitRowNames(browser) {
  const p = await browser.newPage({
    viewport: { width: 1024, height: 850 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const wakes = {};
    const host = catalog(240, [3], wakes);
    const [active, working, scheduled, older] = host.threads;
    host.pinned.add(older.id);
    wakes[scheduled.id] = { atMs: Date.now() + 86400000, check: true };
    await p.addInitScript((id) => {
      sessionStorage.setItem(`codex-draft:${id}`, "Review this note");
    }, older.id);
    await host.setup(p);
    await p.goto(`${origin}/?thread=${active.id}#token=test`);
    const entry = (thread) => p.locator(`#session-entry-${thread.id}`);
    await entry(older).waitFor();
    host.setPreferences({
      desktopFontSizes: { other: 24 },
      sessionListWidth: 240,
      sessionColors: { [older.id]: "blue" },
    });
    await entry(older).locator(".draft-marker").waitFor();
    await entry(older).locator(".unread-dot").waitFor();
    await entry(older).locator(".session-color-swatch").waitFor();
    await entry(scheduled).locator(".pill.scheduled").waitFor();
    const query = p.getByRole("searchbox", { name: "Search loaded sessions" });
    await p.waitForFunction(
      () => getComputedStyle(document.querySelector("#query")).fontSize === "24px",
    );
    for (const [pane, filter, threads] of [
      [240, "", [older, scheduled, working]],
      [240, "Boreal", [older]],
      [390, "", [scheduled]],
    ]) {
      if (pane === 390)
        host.setPreferences({
          desktopFontSizes: { other: 24 },
          sessionListWidth: 390,
          sessionColors: { [older.id]: "blue" },
        });
      await query.fill(filter);
      await p.waitForFunction(
        (w) => document.querySelector("#catalog").offsetWidth === w,
        pane,
      );
      if (filter) await entry(older).locator(".row-title bdi mark").waitFor();
      for (const thread of threads) {
        const cells = await entry(thread).evaluate((node) => {
          const title = node.querySelector(".row-title");
          const name = title.querySelector("bdi");
          const box = (selector) =>
            node.querySelector(selector).getBoundingClientRect();
          const buttons = [box(".row-pin"), box(".row-more")];
          const row = box(".session-row");
          const readable = (r) =>
            r.width > 0 &&
            r.left >= row.left - 1 &&
            r.right <= row.right + 1 &&
            buttons.every(
              (b) =>
                Math.min(r.right, b.right) - Math.max(r.left, b.left) <= 1 ||
                Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top) <= 1,
            );
          const range = document.createRange();
          const text = (name.querySelector("mark:first-child") || name).firstChild;
          range.setStart(text, 0);
          range.setEnd(text, Math.min(3, text.length));
          const prefix = range.getBoundingClientRect(),
            bounds = title.getBoundingClientRect();
          const prefixVisible =
            readable(prefix) &&
            prefix.left >= bounds.left - 1 &&
            prefix.right <= bounds.right + 1;
          const metadataVisible = [".row-time", ".pill"].every((s) => {
            const walker = document.createTreeWalker(
              node.querySelector(s), NodeFilter.SHOW_TEXT,
            );
            const lines = [];
            while (walker.nextNode()) {
              range.selectNodeContents(walker.currentNode);
              lines.push(...range.getClientRects());
            }
            return lines.length > 0 && lines.every(readable);
          });
          return { prefixVisible, metadataVisible };
        });
        assert(
          cells.prefixVisible,
          `Visible session name must include its prefix: ${thread.name}`,
        );
        assert(
          cells.metadataVisible,
          `Date and status must be visible within the row: ${thread.name}`,
        );
      }
    }
  } finally {
    await p.close();
  }
}
async function verifyRowDirectories(browser, split) {
  const page = await browser.newPage({
    viewport: { width: split ? 1024 : 320, height: 820 },
    hasTouch: true,
    isMobile: true,
  });
  const host = catalog(
    split ? 240 : undefined,
    [],
    {},
    {
      mobileFontSizes: { other: 24 },
      desktopFontSizes: { other: 24 },
    },
  );
  host.pinned.clear();
  const [west, east, waiting] = host.threads;
  for (const [thread, checkout] of [
    [west, "west"],
    [east, "east"],
    [waiting, "north"],
  ]) {
    thread.name =
      "Reconcile the weekly invoice exports for regional warehouses";
    thread.cwd = `/demo/checkouts/customer-billing/${checkout}/service`;
    thread.updatedAt = Date.UTC(2025, 8, 25) / 1000;
  }
  waiting.status = { type: "active", activeFlags: ["waitingOnUserInput"] };
  try {
    await host.setup(page);
    await page.goto(
      `${origin}/?${split ? `thread=${host.threads[3].id}` : ""}#token=test`,
    );
    const entry = (thread) => page.locator(`#session-entry-${thread.id}`);
    await entry(west).waitFor();
    assert.equal(await page.locator("#grouping").inputValue(), "recent");
    await page.waitForFunction(
      () =>
        getComputedStyle(document.querySelector(".row-project")).fontSize ===
        "24px",
    );
    if (split) await page.locator("#query").fill("customer-billing");
    for (const [thread, checkout] of [
      [west, "west"],
      [east, "east"],
      [waiting, "north"],
    ]) {
      const field = entry(thread).locator(
        split ? ".directory-match mark" : ".row-project bdi",
      );
      await field.scrollIntoViewIfNeeded();
      // Scrolling to the last filtered checkout reveals the floating Filters button.
      if (split && thread === west)
        await page.locator("#catalog-filter-jump").waitFor();
      const segment = split ? "customer-billing" : `${checkout}/service`;
      const shown = await field.evaluate((element, text) => {
        const node = element.firstChild,
          start = node.textContent.indexOf(text);
        if (start < 0) return false;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + text.length);
        const field = element.closest(".row-project, .directory-match");
        const bounds = field.getBoundingClientRect(),
          rects = [...range.getClientRects()];
        // Hit-test the glyph itself to detect clipping inside its clickable preview.
        const pointerEvents = element.style.pointerEvents;
        element.style.pointerEvents = "auto";
        try {
          return (
            rects.length > 0 &&
            rects.every(
              (r) =>
                r.width > 0 &&
                r.left >= bounds.left - 1 &&
                r.right <= bounds.right + 1 &&
                [r.left + 1, r.right - 1].every((x) =>
                  field.contains(
                    document.elementFromPoint(x, r.top + r.height / 2),
                  ),
                ),
            )
          );
        } finally {
          element.style.pointerEvents = pointerEvents;
        }
      }, segment);
      assert(shown, `The directory label should visibly show ${segment}`);
    }
  } finally {
    await page.close();
  }
}
async function verifyFilters(browser, width, sidebar = 0) {
  const touch = width < 761,
    ctx = await browser.newContext({
      viewport: { width, height: 820 },
      hasTouch: touch,
      isMobile: touch,
    });
  try {
    const p = await ctx.newPage(),
      host = catalog(sidebar);
    await host.setup(p);
    await p.goto(`${origin}/#token=test`);
    const row = p.locator(".session-row").first();
    await row.waitFor();
    if (sidebar) {
      await row.click();
      await p.locator("#history").waitFor();
      await p.waitForFunction(
        (w) =>
          Math.abs(
            document.getElementById("catalog").getBoundingClientRect().width -
              w,
          ) <= 1,
        sidebar,
      );
    }
    const select = p.getByRole("combobox", {
      name: "Group sessions",
      exact: true,
    });
    const query = p.getByRole("searchbox", { name: "Search loaded sessions" });
    const grouping = await select.boundingBox();
    const coarse = await p.evaluate(() => matchMedia("(pointer: coarse)").matches);
    for (const text of ["", "Search"]) {
      await query.fill(text);
      const search = await p.locator(".catalog-search .search").boundingBox();
      const group = await select.boundingBox();
      assert(
        Math.abs(group.y - search.y) <= 1 &&
          Math.abs(group.height - search.height) <= 1 &&
          Math.abs(group.height - grouping.height) <= 1 &&
          (coarse ? search.height === 44 : search.height <= 35),
        `Catalog search and grouping should share a compact row: ${JSON.stringify({ group, search, text, coarse })}`,
      );
    }
    if (width === 390)
      assert(
        grouping.width >= 90,
        "The grouping label fits at the default font size",
      );
    if (width === 320 || sidebar === 240) {
      await query.press("End");
      assert.equal(await query.evaluate((field) => field.scrollLeft), 0);
    }
    await query.fill("");
    const group = p.getByRole("group", {
        name: "Filter sessions",
        exact: true,
      }),
      buttons = group.getByRole("button");
    async function counts(values) {
      await p.waitForFunction(
        (values) =>
          [...document.querySelectorAll("#filters .count")]
            .map((s) => s.textContent)
            .join(",") === values.join(","),
        values,
      );
    }
    await counts([5, 1, 0, 0, 3, 1, 0, 0, 0, 0]);
    const rowGap = await p
      .locator("#session-list .session-entry + .session-entry")
      .first()
      .evaluate((entry) => {
        const bounds = (item) =>
          item.querySelector(".session-face").getBoundingClientRect();
        return bounds(entry).top - bounds(entry.previousElementSibling).bottom;
      });
    assert.equal(
      rowGap,
      width >= 761 ? 5 : 1,
      "Spacing between adjacent session rows",
    );
    if (touch) {
      const more = group.getByRole("combobox", {
        name: "More session filters",
      });
      await more.waitFor();
      assert((await group.boundingBox()).height <= 46);
      assert.equal(await group.getByRole("button").count(), 3);
      await more.selectOption("idle");
      assert.equal(await more.locator("option:checked").innerText(), "Ready 3");
      await p.waitForFunction(
        () => document.querySelectorAll(".session-row").length === 3,
      );
      await group.locator("[data-filter=all]").tap();
      await p.waitForFunction(
        () => document.getElementById("more-filters").value === "",
      );
      const row = p.locator(".session-row").first();
      const title = await row.locator(".row-title").boundingBox();
      const badge = await row.locator(".pill").boundingBox();
      assert(title.y + title.height <= badge.y + 1 && title.width > 180);
    }
    for (const button of await buttons.all()) {
      assert(
        await button.locator(".count").isVisible(),
        `${width}px viewport / ${sidebar}px sidebar hides a filter count`,
      );
      const g = await button.evaluate((n) => {
        const css = getComputedStyle(n),
          btn = n.getBoundingClientRect();
        const content = new Range();
        content.selectNodeContents(n);
        const rects = [...content.getClientRects()].filter(
          (r) => r.height && r.width,
        );
        const edges = [
          "paddingLeft",
          "borderLeftWidth",
          "paddingRight",
          "borderRightWidth",
        ].reduce((sum, k) => sum + parseFloat(css[k]), 0);
        const extra =
          btn.width -
          (Math.max(...rects.map((r) => r.right)) -
            Math.min(...rects.map((r) => r.left))) -
          edges;
        const catalog = document
            .getElementById("catalog")
            .getBoundingClientRect(),
          filters = document.getElementById("filters");
        return {
          extra,
          height: btn.height,
          contained:
            btn.left >= catalog.left - 1 && btn.right <= catalog.right + 1,
          overflow: filters.scrollWidth - filters.clientWidth,
        };
      });
      assert(
        Math.abs(g.extra) <= 1 && g.contained && g.overflow <= 1,
        `Filter ${await button.innerText()} does not fit its contents: ${JSON.stringify(g)}`,
      );
      if (touch) assert(g.height >= 44);
    }
    const needs = group.locator('[data-filter="attention"]');
    const overflow = group.getByRole("combobox", {
      name: "More session filters",
    });
    if (await needs.isVisible()) await (touch ? needs.tap() : needs.click());
    else await overflow.selectOption("attention");
    await p.locator("#list-empty").waitFor();
    assert.equal(await needs.getAttribute("aria-pressed"), "true");
    host.status(1, { type: "active", activeFlags: ["waitingOnApproval"] });
    await counts([5, 0, 1, 0, 3, 1, 0, 0, 0, 0]);
    await p
      .locator(`.session-row[data-thread-id="${host.threads[1].id}"]`)
      .waitFor();
    if (!(await group.locator('[data-filter="working"] .count').isVisible()))
      assert.equal(
        await overflow
          .locator('option[value="working"]:not([hidden])')
          .textContent(),
        "Working 0",
      );
    host.status(1, { type: "idle" });
    await counts([5, 0, 0, 0, 4, 1, 0, 0, 0, 0]);
    await p.locator("#list-empty").waitFor();
    if (!(await needs.locator(".count").isVisible()))
      assert.equal(
        await overflow.locator("option:checked").textContent(),
        "Needs you 0",
      );
    if (!sidebar || sidebar === 330) {
      host.setPreferences({
        sessionListWidth: sidebar || null,
        desktopFontSizes: { other: 24 },
        mobileFontSizes: { other: 24 },
      });
      const query = p.getByRole("searchbox", {
        name: "Search loaded sessions",
      });
      await p.waitForFunction(
        () =>
          getComputedStyle(document.getElementById("query")).fontSize ===
          "24px",
      );
      await group.locator('[data-filter="all"]').click();
      await select.selectOption("directory");
      await query.fill("Boreal");
      await query.press("End");
      await assertGroups(p, { boreal: 2 });
      const input = await query.evaluate((e) => ({
        width: e.getBoundingClientRect().width,
        scroll: e.scrollLeft,
        focused: document.activeElement === e,
      }));
      assert(
        input.width >= 100 && input.scroll === 0 && input.focused,
        `Large-text session search at ${sidebar || width}px: ${JSON.stringify(input)}`,
      );
      const box = await p.locator(".catalog-search .search").boundingBox();
      const groupBox = await select.boundingBox();
      assert(
        Math.abs(groupBox.y - box.y) <= 1 &&
          Math.abs(groupBox.height - box.height) <= 1,
      );
      if (!sidebar && !touch)
        assert(
          groupBox.width >= 100,
          "Wide catalogs leave room for the grouping label",
        );
      assert.equal(
        await select
          .locator("option:checked")
          .evaluate((e) => getComputedStyle(e).fontSize),
        "24px",
      );
      if (width === 320 && browser.browserType().name() === "chromium") {
        await p.emulateMedia({ forcedColors: "active" });
        await select.focus();
        const directoryIcon = await select.screenshot({ scale: "css" });
        await select.selectOption("status");
        assert(
          directoryIcon.equals(await select.screenshot({ scale: "css" })),
          "The closed grouping icon must stay clear of the selected option text in forced colors",
        );
      }
    }
  } finally {
    await ctx.close();
  }
}
async function verifyUnchangedRefresh(browser) {
  const context = await browser.newContext({
    locale: "en-US",
    timezoneId: "America/Los_Angeles",
  });
  try {
    const page = await context.newPage();
    const host = catalog();
    const seconds = (date) => Date.parse(date) / 1000;
    host.threads[0].updatedAt = seconds("2026-12-29T20:00:00Z");
    host.threads[1].updatedAt = seconds("2027-01-01T07:58:00Z");
    await page.clock.setFixedTime(new Date("2027-01-01T07:59:00Z"));
    await host.setup(page);
    await page.goto(`${origin}/#token=test`);
    const entry = (i) => page.locator(`#session-entry-${host.threads[i].id}`);
    const time = (i) => entry(i).locator("time");
    await time(0)
      .filter({ hasText: /^Dec 29$/ })
      .waitFor();
    assert.equal(await time(1).innerText(), "1m ago");
    const pinned = page.locator('.group-toggle[data-group="pinned"]');
    await pinned.click();
    await entry(0).waitFor({ state: "hidden" });
    await page.waitForFunction(id => !document.getElementById("session-entry-" + id).querySelector(".session-face").hasAttribute("data-in-view"), host.threads[0].id);
    await page.evaluate(() => {
      const list = document.getElementById("session-list");
      window.listWrites = 0;
      new MutationObserver((records) => {
        window.listWrites += records.length;
      }).observe(list, { attributes: true, childList: true, subtree: true });
    });
    async function refresh() {
      await page.locator("#refresh").click();
      await page.waitForFunction(
        () => !document.getElementById("refresh").disabled,
      );
      await page.evaluate(
        () =>
          new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          ),
      );
    }
    await refresh();
    assert.equal(await page.evaluate(() => window.listWrites), 0);
    await page.clock.setFixedTime(new Date("2027-01-01T08:01:00Z"));
    host.threads[2].name = "Revised title";
    await refresh();
    assert.equal(await time(1).innerText(), "Dec 31, 2026");
    assert.equal(await time(0).textContent(), "Dec 29, 2026");
    assert.equal(
      await entry(2).locator(".row-title").innerText(),
      "Revised title",
    );
    assert.equal(await pinned.getAttribute("aria-expanded"), "false");
  } finally {
    await context.close();
  }
}
if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const b = await engine.launch(
      engine === chromium
        ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
        : {},
    );
    try {
      await verifyStatusLabels(b);
      await verifySplitRowNames(b);
      for (const split of [false, true]) await verifyRowDirectories(b, split);
      await checkLargeFilterCounts(b);
      await verifyUnchangedRefresh(b);
      for (const touch of [false, true]) {
        await verifyBranchLabels(b, touch);
        await verifyDayGroups(b, touch);
        await verifyCollapsedWaiting(b, touch);
        await verifyFilteredFolds(b, touch);
        await verifyAllGroupFolds(b, touch);
        await verify(b, touch);
      }
      for (const w of [320, 390, 1280]) await verifyFilters(b, w);
      for (const w of [240, 330, 440]) await verifyFilters(b, 1280, w);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });

module.exports = { catalog };
