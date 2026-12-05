const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const directory = "/studio/field notes";
const term = "Ink [blue]";
const sessions = Array.from({ length: 58 }, (_, i) => ({
  id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
  cwd: i === 1 ? `${directory}/samples` : directory,
  name: i === 1 || i >= 28 ? `${term} ${i}` : `Study ${i}`,
  source: "cli",
  updatedAt: 200 - i,
  status: { type: "notLoaded" },
  historyMode: "paginated",
  canAcceptDirectInput: true,
}));
sessions[0].gitInfo = { branch: "feature/ink [blue]" };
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
    const query = page.locator("#query");
    const row = (s) => page.locator(`.session-row[data-thread-id="${s.id}"]`);
    const count = (n) =>
      page.waitForFunction(
        (n) =>
          document.querySelectorAll("#session-list .session-row").length === n,
        n,
      );
    async function holdSearch(control = search) {
      hold = true;
      held = null;
      await query.fill(term);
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
    assert.deepEqual(messages, [distant.name.toLowerCase()]);
    assert.deepEqual(queries, []);
    await switcher.getByRole("combobox").press("Escape");
    await action(globalTitles);
    await count(2);
    await button("Titles searched").waitFor();
    assert.deepEqual(
      queries.map((q) => q.sourceKinds).sort((a, b) => a.length - b.length),
      [[], ["exec", "appServer", "subAgent"]],
    );
    assert.deepEqual(messages, [distant.name.toLowerCase()]);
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
    assert.deepEqual(messages, [distant.name.toLowerCase()]);
    await action(page.locator('[data-filter="all"]'));
    await globalTitles.waitFor();
    assert.equal(await row(sessions[28]).count(), 0);
    await query.fill("");
    await count(25);
    queries.length = 0;
    expectedDirectory = directory;
    await action(button("Filter by working directory"));
    await action(button(directory));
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
    await action(button("More title matches"));
    await count(29);
    await button("Titles searched").waitFor();
    assert(queries.some((p) => p.searchTerm === term && p.cursor));
    await row(sessions[55]).locator(".row-title mark").waitFor();
    await row(sessions[0]).waitFor();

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
    catalog = sessions.slice(0, 27);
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
