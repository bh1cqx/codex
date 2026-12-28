const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 800 },
    hasTouch: phone,
    isMobile: phone,
  });
  page.setDefaultTimeout(5000);
  const thread = (i, name, cwd) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    name,
    cwd,
    source: "cli",
    updatedAt: 1700000000 - i,
    status: { type: "idle" },
  });
  const current = thread(1, "Current report", "/current"),
    first = thread(2, "Ledger", "/east/quarterly"),
    older = thread(3, "Ledger", "/west/quarterly");
  const literal = "Copper.[Plan]+7",
    query = literal.toLowerCase(),
    cursor = "saved+/older=";
  const snippet = `${"Earlier note ".repeat(15)}🪺 ${literal} covered the late entry.`;
  const savedReply = `🪺 The ${literal} decision is in the ledger.`;
  const searches = [],
    writes = [];
  let failMore = true, retryRestore = true;
  const use = (el) => (phone ? el.tap() : el.press("Enter"));
  try {
    await page.clock.install();
    await fixture([current.id], ({ peer, method, id, params }) => {
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "codex/0.174.0" });
      else if (method === "web/preferences/get")
        send({
          colorScheme: "dark",
          palette: "aurora",
          mobileFontSizes: { other: 24 },
        });
      else if (method === "thread/list" && params.archived)
        send({
          data: [first, older]
            .filter(
              (t) =>
                !params.includedThreadIds ||
                params.includedThreadIds.includes(t.id),
            )
            .slice(0, params.limit),
          nextCursor: null,
        });
      else if (method === "thread/search") {
        searches.push(params);
        assert(params.archived && params.currentAccountOnly);
        assert(params.sourceKinds.includes("cli"));
        if (params.searchTerm !== query) send({ data: [], nextCursor: null });
        else if (!params.cursor)
          send({ data: [{ thread: first, snippet }], nextCursor: cursor });
        else if (failMore) {
          failMore = false;
          peer.send(
            JSON.stringify({
              id,
              error: { code: -32000, message: "Earlier matches unavailable" },
            }),
          );
        } else {
          assert.equal(params.cursor, cursor);
          send({
            data: [{ thread: older, snippet: `Follow-up for ${literal}` }],
            nextCursor: null,
          });
        }
      } else if (
        method === "thread/turns/list" &&
        params.threadId === older.id
      ) {
        send({
          data: [
            {
              id: "recorded-turn",
              status: "completed",
              itemsView: "full",
              items: [
                {
                  id: "entry",
                  type: "agentMessage",
                  text: savedReply,
                },
              ],
            },
          ],
          nextCursor: null,
        });
      } else if (method === "thread/unarchive") {
        assert.equal(params.threadId, first.id);
        writes.push(method);
        if (retryRestore) {
          retryRestore = false;
          peer.send(JSON.stringify({ id, error: { code: -32000, message: "Try again" } }));
        } else send({ thread: first });
      } else if (method === "thread/resume" && params.threadId === first.id) {
        writes.push(method);
        send({ thread: first, initialTurnsPage: { data: [], nextCursor: null } });
      } else {
        if (
          [first.id, older.id].includes(params?.threadId) &&
          [
            "thread/resume",
            "thread/unarchive",
            "thread/readState/update",
            "web/catalog/readState/update",
          ].includes(method)
        )
          writes.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${current.id}#token=test`);
    const draft = "Unfinished ledger note";
    await page.locator("#message:enabled").fill(draft);
    if (phone) await use(page.locator("#back"));
    const route = page.url();
    await use(page.locator("#switch-session"));
    const picker = page.locator("#navigator[open]"),
      field = picker.locator("#navigator-search");
    const archive = picker.locator("#navigator-archive");
    await archive.waitFor({ state: "visible" });
    await use(archive);
    await field.fill(query);
    await picker.getByText(/no archived sessions match/i).waitFor();
    const search = picker.getByRole("button", {
      name: "Search saved messages",
      exact: true,
    });
    assert(
      await search.isVisible(),
      "A typed archive filter should offer Search saved messages",
    );
    await page.clock.fastForward(1000);
    assert.deepEqual(searches, []);
    await use(search);
    await picker.getByRole("heading", { name: "Archived messages" }).waitFor();
    const cells = picker.getByRole("gridcell", { name: /^Preview / });
    const hit = (row) => cells.filter({ hasText: row.id });
    const primary = hit(first);
    const mark = primary.locator("mark");
    await mark.waitFor();
    assert.equal(await mark.innerText(), literal);
    assert((await primary.innerText()).includes(first.cwd));
    assert(
      await mark.evaluate((n) => {
        const b = n.getBoundingClientRect(),
          r = n.closest("small").getBoundingClientRect();
        return (
          b.left >= r.left - 1 &&
          b.right <= r.right + 1 &&
          b.top >= r.top - 1 &&
          b.bottom <= r.bottom + 1
        );
      }),
      "The original matched phrase should be visible inside its excerpt",
    );
    const more = picker.getByRole("button", {
      name: "More matches",
      exact: true,
    });
    await use(more);
    await use(picker.getByRole("button", { name: /retry/i }));
    const later = hit(older);
    await later.waitFor();
    assert.equal(await cells.count(), 2);
    assert.deepEqual(
      searches.map((q) => [q.searchTerm, q.cursor ?? null]),
      [
        [query, null],
        [query, cursor],
        [query, cursor],
      ],
    );
    assert(await more.isHidden());
    const restore = later
      .locator('xpath=ancestor::*[@role="row"][1]')
      .getByRole("button", {
        name: `Restore and open ${older.name}`,
        exact: true,
      });
    assert(await restore.isVisible());
    if (phone) await later.tap();
    else {
      await field.press("ArrowDown");
      assert.equal(await later.getAttribute("aria-selected"), "true");
      await field.press("Enter");
    }
    const preview = page.getByRole("dialog", {
      name: "Archived session preview",
      exact: true,
    });
    const message = preview.getByRole("article").filter({ hasText: savedReply });
    await message.waitFor();
    assert.equal(await message.locator("mark").innerText(), literal);
    await page.keyboard.press("Escape");
    await preview.waitFor({ state: "hidden" });
    assert(
      await (phone ? later : field).evaluate(
        (n) => n === document.activeElement,
      ),
    );
    assert.equal(await field.inputValue(), query);
    assert.equal(await later.getAttribute("aria-selected"), "true");
    const details = picker.getByRole("button", {
      name: "Session details",
      exact: true,
    });
    await use(details);
    await search.waitFor();
    assert.equal(await field.inputValue(), query);
    await field.fill("no saved occurrence");
    const before = searches.length;
    await use(search);
    await picker.getByText(/no .*match|no .*found/i).waitFor();
    await details.waitFor();
    await field.fill("Ledger");
    await search.waitFor();
    await picker
      .getByRole("gridcell", { name: /^Restore and open / })
      .filter({ hasText: first.id })
      .waitFor();
    await page.clock.fastForward(1000);
    assert.equal(await field.inputValue(), "Ledger");
    assert.equal(searches.length, before + 1);
    assert.equal(searches.at(-1).searchTerm, "no saved occurrence");
    assert.equal(page.url(), route);
    assert.equal(
      await page.evaluate(
        (id) => sessionStorage.getItem(`codex-draft:${id}`),
        current.id,
      ),
      draft,
    );
    assert.deepEqual(writes, []);
    await field.fill(query);
    await use(search);
    await use(hit(first));
    const restoreHere = preview.getByRole("button", { name: "Restore and open", exact: true });
    await use(restoreHere);
    await preview.getByRole("status").getByText(/Could not restore this session/).waitFor();
    assert.equal(page.url(), route);
    assert.deepEqual(writes, ["thread/unarchive"]);
    await use(restoreHere);
    await page.waitForFunction(
      (id) => new URL(location.href).searchParams.get("thread") === id,
      first.id,
    );
    await page.locator("#message:enabled").waitFor();
    assert.deepEqual(writes, ["thread/unarchive", "thread/unarchive", "thread/resume"]);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const phone of [false, true]) await verify(browser, phone);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
