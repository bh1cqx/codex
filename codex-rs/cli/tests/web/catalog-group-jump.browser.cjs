const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const directory = (suffix) =>
  `/work/shared/long-checkout-name/operations/${suffix}/service`;
const project = (n) => `00000000-0000-4000-8001-${String(n).padStart(12, "0")}`;
const session = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sharedName =
  "Birch — Quarterly operations planning review for research notebooks";
const names = ["Atlas", sharedName, sharedName, "Remove me"];
function host() {
  const threads = names.flatMap((_, g) =>
    Array.from({ length: g === 3 ? 1 : 16 }, (_, i) => ({
      id: session(g * 16 + i + 1),
      projectId: project(g + 1),
      cwd: directory(["north", "east", "west", "retired"][g]),
      name: `Review ${String(i + 1).padStart(2, "0")}`,
      source: "cli",
      historyMode: "paginated",
      canAcceptDirectInput: true,
      status: { type: "idle" },
      updatedAt: 1800000000 - g * 16 - i,
    })),
  );
  const projectNames = new Map(names.map((name, g) => [project(g + 1), name]));
  let owned = threads,
    peer;
  const calls = [];
  const notify = (method, params) =>
    peer.send(JSON.stringify({ method, params }));
  return {
    threads,
    calls,
    waiting(row, flag) {
      row.status = flag ? { type: "active", activeFlags: [flag] } : { type: "idle" };
      notify("thread/status/changed", { threadId: row.id, status: row.status });
    },
    rename(id, name) {
      projectNames.set(id, name);
      notify("project/changed", { projectId: id, changeType: "updated" });
    },
    remove(id) {
      owned = owned.filter((row) => row.id !== id);
      notify("thread/archived", { threadId: id });
    },
    mergeProjects(into, include) {
      for (const row of owned) {
        if (row.projectId === into || !include.includes(row.projectId))
          continue;
        row.projectId = into;
        notify("thread/project/updated", { threadId: row.id, projectId: into });
      }
    },
    switchOwner() {
      owned = [
        {
          ...threads[0],
          id: session(600),
          name: "New owner",
          cwd: "/new/only",
          projectId: project(9),
        },
      ];
      projectNames.set(project(9), "New project");
      notify("account/updated", {});
    },
    setup: fixture([], ({ peer: socket, id, method, params }) => {
      peer = socket;
      let result;
      calls.push(method);
      if (method === "initialize") result = { userAgent: "codex/0.174.0" };
      else if (method === "thread/list") {
        const rows =
          params.sectionId || params.sourceKinds?.length || params.archived
            ? []
            : owned;
        const start = Number(params.cursor || 0),
          page = rows.slice(start, start + params.limit);
        result = {
          data: page,
          nextCursor:
            start + page.length < rows.length
              ? String(start + page.length)
              : null,
        };
      } else if (method === "thread/resume" || method === "thread/read")
        result = {
          thread: owned.find((t) => t.id === params.threadId),
          initialTurnsPage: { data: [], nextCursor: null },
        };
      else if (method === "web/catalog/projectNames")
        result = {
          names: Object.fromEntries(
            params.projectIds
              .filter((k) => projectNames.has(k))
              .map((k) => [k, projectNames.get(k)]),
          ),
        };
      else if (method === "web/preferences/get")
        result = {
          palette: "github",
          colorScheme: "light",
          mobileFontSizes: { other: 24 },
          desktopFontSizes: { other: 14 },
          sessionListWidth: 360,
        };
      else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    }),
  };
}
const painted = (page) =>
  page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      ),
  );
async function verify(browser, phone, split = false) {
  const api = host(),
    page = await browser.newPage({
      viewport: { width: phone ? 320 : 1280, height: phone ? 720 : 820 },
      isMobile: phone,
      hasTouch: phone,
      reducedMotion: "reduce",
    });
  page.setDefaultTimeout(5500);
  const grouping = page.locator("#grouping"),
    catalog = page.locator("#catalog"),
    list = page.locator("#session-list"),
    picker = page.getByRole("dialog", { name: "Jump to group", exact: true });
  const chooser = page.getByRole("button", {
      name: "Jump to group",
      exact: true,
    }),
    filters = page.locator("#catalog-filter-jump"),
    search = picker.getByRole("combobox");
  const group = (key) => list.locator(`.group-toggle[data-group="${key}"]`),
    row = (id) => list.locator(`.session-row[data-thread-id="${id}"]`);
  const options = picker.getByRole("option");
  const hit = (n) => (phone ? n.tap() : n.click());
  async function groupAction() {
    const option = grouping
      .locator("option")
      .filter({ hasText: "Jump to group" });
    await option.waitFor({ state: "attached" });
    await grouping.selectOption(await option.getAttribute("value"));
    await picker.waitFor();
  }
  async function displaysSuffix(option, suffix) {
    return option.evaluate((el, text) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode,
          start = node.data.indexOf(text);
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + text.length);
        const rects = [...range.getClientRects()];
        const owner = node.parentElement;
        if (
          rects.length &&
          rects.every(
            (r) =>
              r.width > 0 &&
              [r.left + 1, r.right - 1].every((x) =>
                owner.contains(
                  document.elementFromPoint(x, r.top + r.height / 2),
                ),
              ),
          )
        )
          return true;
      }
      return false;
    }, suffix);
  }
  async function position(n) {
    await n.evaluate((e) => {
      e.scrollIntoView({ block: "center", behavior: "instant" });
      e.focus({ preventScroll: true });
    });
    await painted(page);
  }
  async function focused(n) {
    await n.evaluate(
      (n) =>
        new Promise((done, reject) => {
          let frames = 0;
          function check() {
            if (n === document.activeElement) {
              done();
              return;
            }
            if (++frames > 60) {
              reject(Error("Group choice did not focus " + n.dataset.group));
              return;
            }
            requestAnimationFrame(check);
          }
          check();
        }),
    );
    await painted(page);
    const point = await n.evaluate((n) => {
      const r = n.getBoundingClientRect(),
        c = document.getElementById("catalog").getBoundingClientRect();
      return {
        inView: r.top >= c.top - 1 && r.bottom <= c.bottom + 1,
        hit: n.contains(
          document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2),
        ),
        roomAfter: c.bottom - r.bottom,
        height: c.height,
      };
    });
    assert(point.inView && point.hit, JSON.stringify(point));
    return point;
  }
  async function rejectRemote(fn) {
    // Opening a conversation refreshes the catalog in the split view.
    for (let i = 0; i < 6; i++) {
      const before = api.calls.length;
      await page.waitForTimeout(150);
      if (before === api.calls.length) break;
    }
    await page.evaluate(() => { window.holdCatalogPoll = true; });
    const first = api.calls.length;
    await fn();
    await page.waitForTimeout(230);
    const later = api.calls
      .slice(first)
      .filter((m) =>
        [
          "thread/list",
          "thread/search",
          "thread/resume",
          "thread/read",
          "web/catalog/projectNames",
        ].includes(m),
      );
    await page.evaluate(() => { window.holdCatalogPoll = false; });
    assert.deepEqual(later, [], "Jump should use the loaded catalog");
  }
  try {
    await page.addInitScript(() => {
      const interval = window.setInterval;
      window.setInterval = (callback, delay, ...args) => interval(
        delay === 4000 ? (...values) => { if (!window.holdCatalogPoll) callback(...values); } : callback,
        delay, ...args,
      );
    });
    await api.setup(page);
    await page.goto(`${origin}/#token=fixture`);
    await row(api.threads[0].id).waitFor();
    while ((await list.locator(".session-row").count()) < api.threads.length) {
      await hit(page.locator("#more-sessions"));
      await painted(page);
    }
    if (split) {
      await hit(row(api.threads[0].id));
      await page.locator("#conversation-title").waitFor();
    }
    assert.equal(
      await grouping
        .locator("option")
        .filter({ hasText: /Jump to group/ })
        .evaluateAll((ns) => ns.some((n) => !n.hidden && !n.disabled)),
      false,
      "Recency with no headings offers no group jump",
    );
    await grouping.selectOption("directory");
    await group(`directory/${directory("east")}`).waitFor();
    const existingGrouping = await grouping.inputValue();
    const west = group(`directory/${directory("west")}`);
    await rejectRemote(async () => {
      await groupAction();
      assert.equal(await grouping.inputValue(), existingGrouping);
      assert(await search.evaluate((n) => n === document.activeElement));
      await search.fill("west");
      await options.first().waitFor();
      assert.equal(await options.count(), 1);
      await search.press("Enter");
      await picker.waitFor({ state: "hidden" });
      const jump = await focused(west);
      assert(
        jump.roomAfter > jump.height / 3,
        "Expanded group should leave reading room below its heading",
      );
    });
    await groupAction();
    const waiting = options.filter({ hasText: "west" });
    const rows = api.threads.filter((thread) => thread.cwd === directory("west"));
    const original = await waiting.elementHandle();
    api.waiting(rows[0], "waitingOnUserInput");
    api.waiting(rows[1], "waitingOnApproval");
    const onlyWaiting = picker.getByRole("button", { name: "Needs you", exact: true });
    await onlyWaiting.waitFor();
    assert.equal(await onlyWaiting.getAttribute("aria-pressed"), "false");
    await hit(onlyWaiting);
    assert.equal(await onlyWaiting.getAttribute("aria-pressed"), "true");
    assert.equal(await options.count(), 1);
    assert(await waiting.evaluate((option, first) => option === first, original));
    const badge = waiting.getByText("2 waiting", { exact: true });
    await badge.waitFor();
    assert(await waiting.evaluate((option) => {
      const label = option.querySelector(".group-waiting");
      const bounds = option.getBoundingClientRect();
      const rect = label.getBoundingClientRect();
      return label.scrollWidth <= label.clientWidth + 1 && rect.left >= bounds.left - 1 &&
        rect.right <= bounds.right + 1 && getComputedStyle(label).pointerEvents === "none";
    }), "The waiting count fits inside its group without stealing its press");
    assert(await waiting.evaluate((option, first) => option === first, original));
    await search.focus();
    assert(await search.evaluate((input) => input === document.activeElement));
    const searchTop = (await search.boundingBox()).y;
    api.waiting(rows[1], null);
    await waiting.getByText("1 waiting", { exact: true }).waitFor();
    assert(await waiting.evaluate((option, first) => option === first, original));
    await search.fill("no such group");
    await picker.getByText("No matching groups.", { exact: true }).waitFor();
    assert(
      Math.abs((await search.boundingBox()).y - searchTop) < 1,
      "Filtering down to an empty group list must keep the search field in place",
    );
    await search.fill("");
    await waiting.getByText("1 waiting", { exact: true }).waitFor();
    api.waiting(rows[0], null);
    await picker.getByText("No groups need a response.", { exact: true }).waitFor();
    assert(
      Math.abs((await search.boundingBox()).y - searchTop) < 1,
      "Resolving the last group must keep the search field in place",
    );
    await onlyWaiting.press("Enter");
    assert((await options.count()) > 1);
    assert(await search.evaluate((input) => input === document.activeElement));
    api.waiting(rows[0], "waitingOnApproval");
    await onlyWaiting.waitFor();
    await onlyWaiting.press("Enter");
    await waiting.getByText("1 waiting", { exact: true }).waitFor();
    await onlyWaiting.focus();
    api.waiting(rows[0], null);
    await picker.getByText("No groups need a response.", { exact: true }).waitFor();
    assert(await onlyWaiting.evaluate((button) => button === document.activeElement));
    assert.equal(await options.count(), 0);
    assert.equal(await onlyWaiting.getAttribute("aria-pressed"), "true");
    api.waiting(rows[1], "waitingOnUserInput");
    await waiting.getByText("1 waiting", { exact: true }).waitFor();
    await search.press("Enter");
    assert(await picker.isVisible(), "A removed selection must not activate a new group");
    await search.press("ArrowDown");
    await search.press("Enter");
    await picker.waitFor({ state: "hidden" });
    await focused(west);
    await groupAction();
    assert.equal(await onlyWaiting.getAttribute("aria-pressed"), "false");
    assert((await options.count()) > 1);
    api.waiting(rows[1], null);
    await onlyWaiting.waitFor({ state: "hidden" });
    if (phone && browser.browserType().name() === "chromium") {
      const eastern = api.threads.find(thread => thread.cwd === directory("east"));
      api.waiting(eastern, "waitingOnApproval");
      api.waiting(rows[0], "waitingOnUserInput");
      const first = options.filter({ hasText: "east" });
      await first.getByText("1 waiting", { exact: true }).waitFor();
      await hit(onlyWaiting);
      assert.equal(await options.count(), 2);
      await first.evaluate(option => option.scrollIntoView({ block: "start" }));
      await painted(page);
      const target = await first.boundingBox();
      const point = {x:target.x + Math.min(24, target.width / 2), y:target.y + Math.min(22, target.height / 2)};
      assert(await first.evaluate((option, p) => option.contains(document.elementFromPoint(p.x,p.y)), point));
      const touch = await page.context().newCDPSession(page);
      await touch.send("Input.dispatchTouchEvent", {type:"touchStart", touchPoints:[point]});
      api.waiting(eastern, null);
      await first.waitFor({state:"detached"});
      const shifted = await waiting.boundingBox();
      assert(point.y >= shifted.y && point.y < shifted.y + shifted.height, JSON.stringify({point, target, shifted}));
      await touch.send("Input.dispatchTouchEvent", {type:"touchEnd", touchPoints:[]});
      await painted(page);
      assert(await picker.isVisible(), "Resolving the pressed group must not jump to its neighbor");
      await page.keyboard.press("Enter");
      assert(await picker.isVisible(), "Enter after a stale touch must leave the chooser open");
      assert(await search.evaluate(input => input === document.activeElement));
      await waiting.tap();
      await picker.waitFor({state:"hidden"});
      await focused(west);
      await touch.detach();
      api.waiting(rows[0], null);
      await groupAction();
    }
    await search.press("Escape");
    await picker.waitFor({ state: "hidden" });
    await position(row(api.threads[22].id));
    await page.keyboard.press("Alt+g");
    await picker.waitFor();
    assert(await search.evaluate((n) => n === document.activeElement));
    await page.keyboard.press("Escape");
    await picker.waitFor({ state: "hidden" });
    await page.waitForFunction(
      (id) => document.activeElement.dataset.threadId === id,
      api.threads[22].id,
    );
    await filters.waitFor();
    await chooser.waitFor();
    const f = await filters.boundingBox(),
      g = await chooser.boundingBox();
    assert(f && g);
    assert(
      f.x + f.width <= g.x + 1 ||
        g.x + g.width <= f.x + 1 ||
        f.y + f.height <= g.y + 1 ||
        g.y + g.height <= f.y + 1,
      "Groups and Filters must be separate targets",
    );
    if (phone) {
      const center = await chooser.evaluate((e) => {
        const r = e.getBoundingClientRect();
        return [
          e.getAttribute("aria-label"),
          document
            .elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
            ?.closest("button") === e,
          r.width,
          r.height,
        ];
      });
      assert(center[1] && center[2] >= 44 && center[3] >= 44);
      await page.touchscreen.tap(g.x + g.width / 2, g.y + g.height / 2);
    } else await chooser.press("Enter");
    await picker.waitFor();
    await search.fill("north");
    await options.first().waitFor();
    await hit(options.first());
    await picker.waitFor({ state: "hidden" });
    await focused(group(`directory/${directory("north")}`));
    await position(row(api.threads[22].id));
    await filters.waitFor();
    await hit(filters);
    await painted(page);
    assert.equal(await catalog.evaluate((e) => e.scrollTop), 0);
    assert.equal(await picker.isVisible(), false);
    await grouping.selectOption("project");
    const p1 = group("project/" + project(2)),
      p2 = group("project/" + project(3));
    await p1.getByText("Birch", { exact: false }).first().waitFor();
    await groupAction();
    await search.fill("Birch");
    await page.waitForFunction(
      () =>
        document.querySelectorAll("#navigator-list [role=option]").length === 2,
    );
    const duplicates = await options.allInnerTexts();
    assert.notEqual(
      duplicates[0],
      duplicates[1],
      "Duplicate project labels must be distinguishable",
    );
    const second = options.filter({ hasText: project(3).slice(-8) });
    await second.waitFor();
    if (phone) {
      for (const id of [project(2), project(3)]) {
        const suffix = id.slice(-8);
        assert(
          await displaysSuffix(options.filter({ hasText: suffix }), suffix),
          "Each duplicate project needs a visible distinguishing ID",
        );
      }
    }
    await hit(second);
    await picker.waitFor({ state: "hidden" });
    await focused(p2);
    await page.keyboard.press("Alt+g");
    await picker.waitFor();
    await page.keyboard.press("Escape");
    await picker.waitFor({ state: "hidden" });
    await focused(p2);
    const filter = page.locator("#query");
    await filter.fill("Review");
    await painted(page);
    await hit(p1);
    assert.equal(await p1.getAttribute("aria-expanded"), "false");
    await position(row(api.threads[37].id));
    await page.keyboard.press("Shift+ArrowDown");
    const selectedRows = () =>
      list
        .locator(".session-entry[data-selected] .session-row")
        .evaluateAll((ns) => ns.map((n) => n.dataset.threadId));
    await page.waitForFunction(
      () =>
        document.querySelectorAll(".session-entry[data-selected]").length >= 2,
    );
    const selectedBefore = await selectedRows();
    await hit(chooser);
    await picker.waitFor();
    await search.fill(project(2).slice(-8));
    await options.first().waitFor();
    await hit(options.first());
    await picker.waitFor({ state: "hidden" });
    await focused(p1);
    assert.equal(await p1.getAttribute("aria-expanded"), "false");
    assert.equal(await filter.inputValue(), "Review");
    assert.equal(await grouping.inputValue(), "project");
    assert.deepEqual(await selectedRows(), selectedBefore);
    await page.keyboard.press("Escape");
    await filter.fill("");
    await painted(page);
    await groupAction();
    const target = options.filter({ hasText: "Remove me" });
    for (
      let i = 0;
      i < 5 && (await target.getAttribute("aria-selected")) !== "true";
      i++
    )
      await search.press("ArrowDown");
    const stale = await target.elementHandle();
    assert.equal(await target.getAttribute("aria-selected"), "true");
    api.remove(api.threads.at(-1).id);
    await group("project/" + project(4)).waitFor({ state: "detached" });
    await target.waitFor({ state: "detached" });
    await stale.evaluate((e) => e.click());
    await search.press("Enter");
    assert(
      await picker.isVisible(),
      "A removed choice must not jump to its replacement",
    );
    await hit(options.filter({ hasText: "Atlas" }));
    await picker.waitFor({ state: "hidden" });
    await focused(group("project/" + project(1)));
    await groupAction();
    await search.fill("Birch");
    await options.first().waitFor();
    const renamedOption = options.filter({ hasText: project(3).slice(-8) });
    if ((await renamedOption.getAttribute("aria-selected")) !== "true")
      await search.press("ArrowDown");
    assert.equal(await renamedOption.getAttribute("aria-selected"), "true");
    api.rename(project(3), "Zinnia");
    await p2.getByText("Zinnia", { exact: false }).first().waitFor();
    await renamedOption.waitFor({ state: "detached" });
    await search.press("Enter");
    assert(
      await picker.isVisible(),
      "A match removed by a rename requires a new choice",
    );
    await search.press("ArrowDown");
    await search.press("Enter");
    await picker.waitFor({ state: "hidden" });
    await focused(p1);
    await groupAction();
    await search.fill("Zinnia");
    await options.first().waitFor();
    await search.press("Enter");
    await picker.waitFor({ state: "hidden" });
    await focused(p2);
    await position(row(api.threads[40].id));
    await chooser.waitFor();
    await hit(chooser);
    await picker.waitFor();
    api.mergeProjects(project(3), [project(1), project(2)]);
    await p1.waitFor({ state: "detached" });
    await group("project/" + project(1)).waitFor({ state: "detached" });
    await chooser.waitFor({ state: "hidden" });
    await page.keyboard.press("Escape");
    await picker.waitFor({ state: "hidden" });
    await page.waitForFunction(
      () =>
        document.activeElement ===
        document.getElementById("catalog-filter-jump"),
    );
    await grouping.selectOption("directory");
    await group(`directory/${directory("east")}`).waitFor();
    await groupAction();
    await search.fill("east");
    await options.first().waitFor();
    const previousOwner = await options.first().elementHandle();
    api.switchOwner();
    await row(session(600)).waitFor();
    await previousOwner.evaluate((e) => e.click());
    assert(!(await p2.count()));
    assert.equal(
      await grouping
        .locator("option")
        .filter({ hasText: /Jump to group/ })
        .evaluateAll((ns) => ns.some((n) => !n.hidden && !n.disabled)),
      false,
    );
    assert(await chooser.isHidden());
    if (await picker.isVisible())
      assert.equal(
        await picker.getByRole("option").filter({ hasText: "east" }).count(),
        0,
      );
  } finally {
    await page.close();
  }
}
async function groupArrowKeys(browser) {
  const api = host();
  const page = await browser.newPage();
  try {
    await api.setup(page);
    await page.goto(`${origin}/#token=fixture`);
    const list = page.locator("#session-list");
    const groupName = `directory/${directory("east")}`;
    const group = list.locator(`.group-toggle[data-group="${groupName}"]`);
    await list.locator(".session-row").first().waitFor();
    while ((await list.locator(".session-row").count()) < api.threads.length)
      await page.locator("#more-sessions").click();
    await page.locator("#grouping").selectOption("directory");
    await group.waitFor();
    await painted(page);
    const row = (index) =>
      list.locator(`.session-row[data-thread-id="${api.threads[index].id}"]`);
    const focused = (node) =>
      node.evaluate((element) => element === document.activeElement);
    await row(31).focus();
    await page.keyboard.down("ArrowLeft");
    await page.keyboard.down("ArrowLeft");
    await page.keyboard.up("ArrowLeft");
    assert(await focused(group));
    assert.equal(await group.getAttribute("aria-expanded"), "true");
    await page.keyboard.press("ArrowLeft");
    assert.equal(await group.getAttribute("aria-expanded"), "false");
    assert(await row(31).isHidden());
    await page.keyboard.down("ArrowRight");
    await page.keyboard.down("ArrowRight");
    await page.keyboard.up("ArrowRight");
    assert.equal(await group.getAttribute("aria-expanded"), "true");
    assert(await focused(group));
    await page.keyboard.press("ArrowRight");
    assert(await focused(row(16)));
    // Native text editing and modified arrows keep their usual behavior.
    const query = page.locator("#query");
    await query.fill("Review");
    await query.press("End");
    await page.keyboard.press("ArrowLeft");
    assert.equal(await query.evaluate((input) => input.selectionStart), 5);
    await query.fill("");
    await group.focus();
    await group.press("Shift+ArrowLeft");
    assert.equal(await group.getAttribute("aria-expanded"), "true");
    assert(!api.calls.includes("thread/resume"));
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    await verify(browser, false);
    await verify(browser, false, true);
    await verify(browser, true);
    await groupArrowKeys(browser);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
