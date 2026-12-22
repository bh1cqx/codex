const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 800 },
    hasTouch: phone,
    isMobile: phone,
  });
  page.setDefaultTimeout(5000);
  const folder = "/studio";
  const sessions = Array.from({ length: 53 }, (_, i) => ({
    id: `a000beef-0123-4abc-89ab-${String(i + 1).padStart(12, "0")}`,
    name: `Sketch ${i + 1}`,
    source: "cli",
    cwd: i === 2 ? `${folder}/nested` : folder,
    status: { type: "notLoaded" },
    updatedAt: 1000 - i,
    canAcceptDirectInput: true,
  }));
  const exact = sessions.at(-1);
  exact.source = { custom: "studio" };
  const mention = sessions[0];
  mention.name = `Notes on ${exact.id}`;
  const olderMention = sessions.at(-2);
  olderMention.name = `Follow-up on ${exact.id}`;
  const pasted = ` ${exact.id.toUpperCase()} `;
  const lookups = [],
    searches = [],
    historyReads = [],
    resumes = [];
  let catalog = sessions;
  let hold, socket, failure;
  async function holdLookup(activate) {
    let finish;
    hold = (deliver) => (finish = deliver);
    await activate();
    for (let i = 0; !finish && i < 100; i++) await page.waitForTimeout(25);
    assert(finish, "Expected an exact-ID lookup");
    return finish;
  }
  try {
    await page.addInitScript((id) => {
      sessionStorage.setItem(`codex-draft:${id}`, "Unsent notes");
    }, mention.id);
    await fixture([], ({ method, params, id, peer }) => {
      socket = peer;
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "codex/0.174.0" });
      else if (method === "thread/list") {
        const ids = params.includedThreadIds;
        const sources = params.sourceKinds ?? [];
        const rows = catalog.filter(
          (s) =>
            !params.archived &&
            !params.sectionId &&
            (!params.cwd || s.cwd === params.cwd) &&
            (!ids || ids.includes(s.id)) &&
            (sources.length
              ? sources.includes(s.source)
              : s.source === "cli" || s.source.custom),
        );
        const start = Number(params.cursor ?? 0);
        const end = start + params.limit;
        const deliver = () =>
          send({
            data: rows.slice(start, end),
            nextCursor: end < rows.length ? String(end) : null,
          });
        if (ids?.length) {
          lookups.push(params);
          assert.equal(params.currentAccountOnly, true);
          assert.equal(params.archived, false);
          assert.equal(params.useStateDbOnly, true);
          if (ids.includes(exact.id)) {
            assert.deepEqual(ids, [exact.id]);
            assert.equal(params.limit, 1);
            if (failure) {
              peer.send(JSON.stringify({ id, error: failure }));
              return true;
            }
          }
        }
        if (hold && rows.includes(exact) && ids) {
          hold(deliver);
          hold = null;
        } else deliver();
      } else if (method === "thread/search") {
        assert.equal(params.currentAccountOnly, true);
        searches.push(params.searchTerm);
        send({
          data: catalog
            .filter((s) =>
              s.name.toLowerCase().includes(params.searchTerm.toLowerCase()),
            )
            .map((thread) => ({ thread })),
          nextCursor: null,
        });
      } else if (method === "thread/resume" || method === "thread/read") {
        if (method === "thread/resume") resumes.push(params.threadId);
        else if (params.threadId === exact.id)
          historyReads.push(params.threadId);
        send({
          thread: catalog.find((s) => s.id === params.threadId),
          initialTurnsPage: { data: [], nextCursor: null },
        });
      } else return false;
      return true;
    })(page);
    const row = (s) => page.locator(`.session-row[data-thread-id="${s.id}"]`);
    const button = (name) => page.getByRole("button", { name, exact: true });
    const activate = (control) =>
      phone ? control.tap() : control.press("Enter");
    const query = page.locator("#query");
    const find = button("Find session by ID");
    async function selectColor(label) {
      await activate(page.locator("#filter-color"));
      await activate(
        page.getByRole("menuitemradio", { name: label, exact: true }),
      );
    }
    const paint = () =>
      page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
    await page.goto(origin + "/#token=test");
    await row(mention).waitFor();
    await query.fill(exact.id.slice(0, -1));
    const searchOptions = button("More search options");
    if (await searchOptions.isVisible()) await activate(searchOptions);
    await button("Search all sessions").waitFor();
    assert(await find.isHidden());
    await query.fill(pasted);
    await find.waitFor();
    assert(await row(mention).isVisible());
    assert.equal(await row(exact).count(), 0);
    assert.equal(lookups.length + searches.length, 0);
    if (phone) await activate(find);
    else {
      await page.keyboard.down("Enter");
      await row(exact).waitFor();
      await page.keyboard.down("Enter");
      await page.keyboard.up("Enter");
    }
    await row(exact).waitFor();
    await button("Session found").waitFor();
    assert(lookups.some((p) => p.includedThreadIds.includes(exact.id)));
    assert.deepEqual(historyReads, []);
    assert.deepEqual(resumes, []);
    assert.equal(searches.length, 0);
    if (phone) await activate(row(exact));
    else await query.press("Enter");
    await page.locator("#conversation-title").getByText(exact.name).waitFor();
    assert.deepEqual(resumes, [exact.id]);
    await activate(page.locator("#back"));
    await row(exact).waitFor();
    await page.waitForFunction(
      (id) => document.activeElement?.dataset.threadId === id,
      exact.id,
    );

    await query.fill("");
    await row(exact).waitFor({ state: "detached" });
    const drafts = page.locator('#filters [data-filter="drafts"]');
    if (await drafts.isVisible()) await activate(drafts);
    else await page.locator("#more-filters").selectOption("drafts");
    await page.locator('#filters [data-filter="drafts"][aria-pressed="true"]').waitFor({
      state: "attached",
    });
    await query.fill(sessions.at(-2).id);
    await page.locator("#list-empty").waitFor();
    const draftLookups = () =>
      lookups.filter((p) => p.includedThreadIds.includes(sessions.at(-2).id));
    const before = draftLookups().length;
    await query.press("Enter");
    await paint();
    assert.equal(draftLookups().length, before);
    assert.equal(await page.locator("#navigator[open]").count(), 0);
    await activate(find);
    await button("Session found").waitFor();
    assert.equal(await row(sessions.at(-2)).count(), 0);
    await activate(page.locator('[data-filter="all"]'));
    await query.fill("");

    const dialog = page.locator("#navigator[open]");
    const input = dialog.locator("#navigator-search");
    const options = dialog.locator("#navigator-list .navigator-option");
    const finish = await holdLookup(async () => {
      if (phone) {
        await query.fill(pasted);
        await activate(button("Search mentions"));
      } else {
        await activate(page.locator("#switch-session"));
        await input.fill(pasted);
      }
    });
    await options.filter({ hasText: mention.name }).waitFor();
    await input.press("Enter");
    assert(await dialog.isVisible());
    finish();
    await options.first().getByText(exact.name, { exact: true }).waitFor();
    await options.filter({ hasText: olderMention.name }).waitFor();
    assert(await options.filter({ hasText: mention.name }).isVisible());
    assert.equal(await options.first().getAttribute("aria-selected"), "true");
    assert.equal(await options.filter({ hasText: exact.name }).count(), 1);
    await input.fill("Notes on");
    await options.first().getByText(mention.name, { exact: true }).waitFor();
    await input.fill("No such sketch");
    await dialog.getByText("No matching sessions.", { exact: true }).waitFor();
    assert(searches.includes("No such sketch"));
    await input.press("Escape");
    await dialog.waitFor({ state: "hidden" });

    await activate(button("Filter by working directory"));
    await activate(button(`${folder}/nested`));
    await query.fill(pasted);
    await page.locator("#list-empty").waitFor();
    const beforeFolder = lookups.length;
    const beforeSearches = searches.length;
    await activate(find);
    await page.getByText("No ID match", { exact: true }).waitFor();
    assert(lookups.length > beforeFolder);
    assert(
      lookups.slice(beforeFolder).every((p) => p.cwd === `${folder}/nested`),
    );
    assert.equal(searches.length, beforeSearches);
    assert.equal(await row(exact).count(), 0);
    await activate(page.locator("#clear-directory"));

    await selectColor("Blue");
    await query.fill(pasted);
    await activate(find);
    await button("Session found").waitFor();
    assert.equal(await row(exact).count(), 0);
    await selectColor("All sessions");
    await activate(page.locator('[data-filter="working"]'));
    await page
      .locator('[data-filter="working"][aria-pressed="true"]')
      .waitFor();
    await button("Session found").waitFor();
    assert.equal(await row(exact).count(), 0);
    await activate(page.locator('[data-filter="all"]'));

    await query.fill("");
    await query.fill(pasted);
    failure = { code: -32000, message: "Try again" };
    await activate(find);
    const retry = button("Retry ID lookup");
    await retry.waitFor();
    failure = { code: -32602, message: "Unsupported ID filter" };
    await activate(retry);
    await button("ID lookup unavailable").waitFor();
    assert.equal(await row(exact).count(), 0);
    failure = null;

    for (const change of ["query", "socket", "account"]) {
      await query.fill("");
      await query.fill(pasted);
      const finish = await holdLookup(() => activate(find));
      if (change === "query") await query.fill("Local edit");
      else if (change === "socket") {
        await socket.close({ code: 1000 });
        await page.locator('#connection[data-state="disconnected"]').waitFor();
        await page.locator('#connection[data-state="connected"]').waitFor();
      } else {
        catalog = [sessions[1]];
        socket.send(JSON.stringify({ method: "account/updated", params: {} }));
        await row(sessions[1]).waitFor();
      }
      finish();
      await paint();
      assert.equal(await row(exact).count(), 0);
    }
    assert.deepEqual(resumes, [exact.id]);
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
