const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const directory = "/studio/field notes";
const term = "Ink [blue]";
const sessions = Array.from({ length: 58 }, (_, i) => ({
  id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
  cwd: directory,
  name: i === 1 || i >= 28 ? `${term} ${i}` : `Study ${i}`,
  source: "cli",
  updatedAt: 200 - i,
  status: { type: "notLoaded" },
  historyMode: "paginated",
  canAcceptDirectInput: true,
}));
sessions[0].gitInfo = { branch: "feature/ink [blue]" };
const otherScope = "Layer survey";
sessions[1].cwd = "/drafts/ink\\grid [1]\n ";
sessions[2].cwd = "";
sessions[3].cwd = "/archive/ink\\grid [1]\n ";
sessions[3].name = `${term} sibling`;
for (const session of sessions.slice(0, -2))
  if (session.cwd) session.name += ` ${otherScope}`;
const distant = sessions.at(-1);
distant.name = "Distant mica";
const previewMatch = sessions.at(-2);
previewMatch.cwd = `${directory}/samples`;
previewMatch.preview = `Earlier notes about ${distant.name}`;
previewMatch.name = "Workshop";

async function check(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 800 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(5000);
  const queries = [];
  const messages = [];
  let expectedDirectory;
  let catalog = sessions;
  let failure = null;
  let hold = false;
  let held;
  let socket;
  let resumes = 0;
  try {
    await page.addInitScript(
      (id) => sessionStorage.setItem(`codex-draft:${id}`, "Unsent study notes"),
      sessions[0].id,
    );
    await fixture([], ({ method, id, params, peer }) => {
      socket = peer;
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "codex/0.174.0" });
      else if (method === "web/preferences/get")
        send({
          colorScheme: "system",
          palette: "github",
          sessionColors: Object.fromEntries(
            [0, 1, 3].map((i) => [sessions[i].id, "blue"]),
          ),
        });
      else if (method === "thread/list") {
        const query = params.searchTerm;
        if (query) {
          queries.push(params);
          assert.equal(params.cwd, expectedDirectory);
          assert.equal(
            Object.hasOwn(params, "cwd"),
            Boolean(expectedDirectory),
          );
          assert.equal(params.archived, false);
          assert.equal(params.currentAccountOnly, true);
          assert.equal(params.useStateDbOnly, true);
          if (failure) {
            peer.send(JSON.stringify({ id, error: failure }));
            return true;
          }
        }
        const rows =
          params.archived || params.sectionId || params.sourceKinds?.length
            ? []
            : catalog.filter(
                (s) =>
                  (!params.cwd || s.cwd === params.cwd) &&
                  (!query ||
                    s.name.includes(query) ||
                    s.preview?.includes(query)) &&
                  (!params.includedThreadIds ||
                    params.includedThreadIds.includes(s.id)),
              );
        const start = Number(params.cursor ?? 0);
        const end = start + params.limit;
        const finish = () =>
          send({
            data: rows.slice(start, end),
            nextCursor: end < rows.length ? String(end) : null,
          });
        if (hold && query && !params.sourceKinds?.length) held = finish;
        else finish();
      } else if (method === "thread/search") {
        messages.push(params.searchTerm);
        send({ data: [], nextCursor: null });
      } else if (method === "thread/resume" || method === "thread/read") {
        if (method === "thread/resume") resumes++;
        send({
          thread: catalog.find((s) => s.id === params.threadId),
          initialTurnsPage: { data: [], nextCursor: null },
        });
      } else return false;
      return true;
    })(page);
    const button = (name) => page.getByRole("button", { name, exact: true });
    const search = button("Search titles in this directory");
    const globalTitles = button("Search titles");
    const action = (n) => (phone ? n.tap() : n.press("Enter"));
    const revealGlobalSearch = async () => {
      const options = button("More search options");
      if (await options.isVisible() && await options.getAttribute("aria-expanded") === "false")
        await action(options);
    };
    const query = page.locator("#query");
    const row = (s) => page.locator(`.session-row[data-thread-id="${s.id}"]`);
    const rowDirectory = page.getByRole("menuitem", {
      name: "Filter to this directory",
      exact: true,
    });
    const openRowMenu = async (session) => {
      const target = row(session);
      if (phone)
        await target
          .locator("xpath=ancestor::li[1]")
          .locator(".row-more")
          .tap();
      else await target.press("Shift+F10");
      await page.locator("#row-menu").waitFor();
    };
    const count = (n) =>
      page.waitForFunction(
        (n) =>
          document.querySelectorAll("#session-list .session-row").length === n,
        n,
      );
    async function holdSearch(control = search, text = term) {
      hold = true;
      held = null;
      await query.fill(text);
      if (control === globalTitles) await revealGlobalSearch();
      await action(control);
      await button("Searching titles…").waitFor();
      for (let i = 0; !held && i < 100; i++) await page.waitForTimeout(25);
      assert(held, "Expected an outstanding directory lookup");
      hold = false;
    }
    const afterPaint = () =>
      page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
    async function deliver() {
      held();
      await afterPaint();
    }
    async function holdEnter(control, result) {
      await control.focus();
      await page.keyboard.down("Enter");
      await result.waitFor();
      await page.keyboard.down("Enter");
      await page.keyboard.up("Enter");
      await afterPaint();
    }
    await page.goto(origin + "/#token=test");
    await row(sessions[0]).waitFor();
    await openRowMenu(sessions[2]);
    assert(await rowDirectory.isHidden());
    await page.keyboard.press("Escape");
    await action(page.locator("#select-sessions"));
    for (const session of sessions.slice(0, 2)) await action(row(session));
    await openRowMenu(sessions[0]);
    assert(await rowDirectory.isHidden());
    await page.keyboard.press("Escape");
    await action(page.locator("#select-sessions"));

    const color = page.locator("#filter-color");
    await action(color);
    await action(
      page.getByRole("menuitemradio", { name: "Blue", exact: true }),
    );
    if (phone) await page.locator("#more-filters").selectOption("saved");
    else await action(page.locator('[data-filter="saved"]'));
    await query.fill(term);
    await row(sessions[3]).waitFor();
    await openRowMenu(sessions[1]);
    assert(
      await rowDirectory.isVisible(),
      "The session row should offer Filter to this directory",
    );
    expectedDirectory = sessions[1].cwd;
    await action(rowDirectory);
    await count(1);
    await row(sessions[1]).waitFor();
    assert.deepEqual(
      queries,
      [],
      "Local matches require no saved title search",
    );
    await openRowMenu(sessions[1]);
    assert(await rowDirectory.isHidden());
    await page.keyboard.press("Escape");
    await action(search);
    await button("Titles searched").waitFor();
    assert(queries.some((request) => request.cwd === sessions[1].cwd));
    await action(page.locator("#clear-directory"));
    expectedDirectory = undefined;
    await row(sessions[3]).waitFor();
    assert.match(await color.getAttribute("aria-label"), /Blue/);
    assert.equal(await query.inputValue(), term);
    assert.equal(
      await page.locator('[data-filter="saved"]').getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(resumes, 0);
    await action(color);
    await action(page.getByRole("menuitemradio", { name: "All sessions" }));
    await action(page.locator('[data-filter="all"]'));
    queries.length = 0;
    await query.fill(distant.name);
    await count(0);
    await globalTitles.waitFor();
    assert.deepEqual(queries, []);
    assert.deepEqual(messages, []);
    await query.press("Enter");
    const switcher = page.locator("#navigator[open]");
    await switcher
      .getByText("No matching sessions.", { exact: true })
      .waitFor();
    assert.deepEqual(messages, [distant.name]);
    assert.deepEqual(queries, []);
    await switcher.locator("#navigator-search").press("Escape");
    await action(globalTitles);
    await count(2);
    await button("Titles searched").waitFor();
    assert.deepEqual(
      queries.map((q) => q.sourceKinds).sort((a, b) => a.length - b.length),
      [[], ["exec", "appServer", "subAgent"]],
    );
    assert.deepEqual(messages, [distant.name]);
    await row(previewMatch).locator(".snippet-line mark").waitFor();
    await action(row(previewMatch));
    await page
      .locator("#conversation-title")
      .getByText(previewMatch.name)
      .waitFor();
    await action(page.locator("#back"));
    await page.locator("#workspace.reading").waitFor({ state: "hidden" });
    assert(
      await row(previewMatch).evaluate((el) => el === document.activeElement),
    );
    assert.equal(await query.inputValue(), distant.name);
    assert.equal(resumes, 1);

    for (const [lookup, target] of [
      [distant.name, distant],
      [distant.id, distant],
      [otherScope, sessions[48]],
    ]) {
      if (lookup === distant.id) {
        await query.fill(lookup);
        await query.press("Enter");
      } else if (lookup === otherScope) {
        await query.fill(lookup);
        await revealGlobalSearch();
        await action(globalTitles);
        await action(button("More title matches"));
        await row(target).waitFor();
        await button("More title matches").waitFor();
      }
      await row(target).waitFor();
      expectedDirectory = directory;
      const priorQueries = queries.length;
      await openRowMenu(target);
      await action(rowDirectory);
      await page.locator("#clear-directory").waitFor();
      await afterPaint();
      assert(
        await row(target).isVisible(),
        "Scoping a confirmed saved result must keep the selected row visible",
      );
      assert.equal(queries.length, priorQueries);
      if (lookup === otherScope) {
        const more = button("More title matches");
        await more.waitFor();
        await row(sessions[1]).waitFor({ state: "hidden" });
        await holdSearch(more, lookup);
        assert(await row(target).isVisible());
        await deliver();
        await more.waitFor();
        assert(
          queries
            .slice(priorQueries)
            .some((request) => request.cwd === directory),
        );
        assert(
          queries
            .slice(priorQueries)
            .every((request) => request.cursor == null),
          "The first scoped title lookup starts its own directory cursor",
        );
      } else {
        await count(1);
        if (lookup === distant.name) await button("Titles searched").waitFor();
      }
      assert(await row(target).isVisible());
      assert.equal(await query.inputValue(), lookup);
      assert.equal(resumes, 1);
      expectedDirectory = undefined;
      await action(page.locator("#clear-directory"));
    }

    await holdSearch(globalTitles);
    if (phone) await page.locator("#more-filters").selectOption("drafts");
    else await action(page.locator('[data-filter="drafts"]'));
    await deliver();
    await query.fill(distant.name);
    await count(0);
    assert(await globalTitles.isHidden());
    const draftQueries = queries.length;
    await query.press("Enter");
    assert.equal(queries.length, draftQueries);
    assert.deepEqual(messages, [distant.name]);
    await action(page.locator('[data-filter="all"]'));
    await globalTitles.waitFor();
    assert.equal(await row(sessions[28]).count(), 0);
    await query.fill("");
    await count(25);
    queries.length = 0;
    expectedDirectory = directory;
    await row(sessions[24]).scrollIntoViewIfNeeded();
    await openRowMenu(sessions[24]);
    await action(rowDirectory);
    assert(
      await page.locator("#filter-directory").evaluate((control) => {
        const { top, bottom } = control.getBoundingClientRect();
        const catalog = control.closest("#catalog").getBoundingClientRect();
        return (
          document.activeElement === control &&
          top >= catalog.top &&
          bottom <= catalog.bottom
        );
      }),
      "Filtering from a distant row should focus the visible directory control",
    );
    await button("Load more in this directory").waitFor();
    await query.fill(term);
    await count(1);
    await row(sessions[0]).locator(".snippet-line mark").waitFor();
    await search.waitFor();
    assert.deepEqual(queries, []);
    assert(await button("Search all sessions").isHidden());
    if (phone) await action(search);
    else await holdEnter(search, button("More title matches"));
    await count(26);
    assert(!queries.some((p) => p.cursor));
    assert.equal(await row(sessions[1]).count(), 0);
    const priorMatches = new Set(
      await page
        .locator("#session-list .session-row")
        .evaluateAll((rows) => rows.map((r) => r.dataset.threadId)),
    );
    await action(button("More title matches"));
    await count(29);
    await button("Titles searched").waitFor();
    const firstNewId = (
      await page
        .locator("#session-list .session-entry:not([hidden]) .session-row")
        .evaluateAll((rows) => rows.map((r) => r.dataset.threadId))
    ).find((id) => !priorMatches.has(id));
    const firstNew = page.locator(
      `.session-row[data-thread-id="${firstNewId}"]`,
    );
    await firstNew.and(page.locator(":focus")).waitFor();
    const beforeRefresh = await firstNew.elementHandle();
    await page.locator("#refresh").evaluate((control) => control.click());
    await page.waitForFunction(() => !document.getElementById("refresh").disabled);
    assert(
      await firstNew.evaluate((r, before) => {
        if (r !== before || r !== document.activeElement) return false;
        const box = r.getBoundingClientRect();
        const view = r.closest("#catalog").getBoundingClientRect();
        return box.top >= view.top && box.bottom <= view.bottom;
      }, beforeRefresh),
      "refreshing an unchanged title match keeps its focused row and scroll position",
    );
    await beforeRefresh.dispose();
    assert(queries.some((p) => p.searchTerm === term && p.cursor));
    await row(sessions[55]).locator(".row-title mark").waitFor();
    await row(sessions[0]).waitFor();

    const previousQueries = queries.length;
    await action(button("Clear filters and search"));
    await action(button("Restore cleared filters and search"));
    await row(sessions[55]).locator(".row-title mark").waitFor();
    assert.equal(await query.inputValue(), term);
    assert(queries.slice(previousQueries).some((request) =>
      request.cwd === directory && request.searchTerm === term && request.cursor));

    await query.fill(distant.name);
    await count(0);
    assert(!queries.some((p) => p.searchTerm === distant.name));
    await holdEnter(query, row(distant));
    assert.equal(resumes, 1);
    assert(await page.locator("#workspace.reading").isHidden());
    await action(row(distant));
    await page.locator("#conversation-title").getByText(distant.name).waitFor();
    await action(page.locator("#back"));
    await page.locator("#workspace.reading").waitFor({ state: "hidden" });
    await row(distant).waitFor();
    assert.equal(await query.inputValue(), distant.name);
    assert(
      await row(distant).evaluate((node) => node === document.activeElement),
    );

    await query.fill("No such title");
    await search.waitFor();
    failure = { code: -32000, message: "Temporarily unavailable" };
    await action(search);
    await button("Retry title search").waitFor();
    failure = null;
    await action(button("Retry title search"));
    await button("Titles searched").waitFor();
    await count(0);
    await button("Load more in this directory").waitFor();

    await holdSearch();
    await query.fill("Locally edited");
    await deliver();
    await count(0);
    await query.fill("");
    await count(25);
    assert.equal(await row(sessions[28]).count(), 0);
    assert(!queries.some((p) => p.searchTerm === "Locally edited"));

    await holdSearch();
    await action(page.locator("#clear-directory"));
    expectedDirectory = undefined;
    await revealGlobalSearch();
    await button("Search all sessions").waitFor();
    await deliver();
    assert.equal(await row(sessions[28]).count(), 0);
    await action(button("Filter by working directory"));
    await action(button(directory));
    expectedDirectory = directory;
    await query.fill("");

    if (phone) await page.locator("#more-filters").selectOption("drafts");
    else await action(page.locator('[data-filter="drafts"]'));
    await count(1);
    await query.fill(distant.name);
    await count(0);
    const before = queries.length;
    await query.press("Enter");
    assert.equal(queries.length, before);
    await action(search);
    await button("Titles searched").waitFor();
    assert(queries.length > before);
    await count(0);
    await action(page.locator('[data-filter="all"]'));

    await action(page.locator("#clear-directory"));
    expectedDirectory = undefined;
    await holdSearch(globalTitles);
    catalog = sessions.slice(0, 29);
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await row(sessions[1]).waitFor();
    await deliver();
    await count(25);
    assert.equal(await row(sessions[28]).count(), 0);
    assert.equal(await query.inputValue(), "");
    await query.fill("Another project");
    await button("Search all sessions").waitFor();
    assert(await search.isHidden());
    await action(button("Filter by working directory"));
    await action(button(directory));
    expectedDirectory = directory;
    await query.fill("Unsupported");
    failure = { code: -32602, message: "Unknown title filter" };
    await action(search);
    await button("Title search unavailable").waitFor();
    await button("Load more in this directory").waitFor();
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const phone of [false, true]) await check(browser, phone);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
