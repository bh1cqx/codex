const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, width) {
  const phone = width === 320;
  const page = await browser.newPage({
    viewport: { width, height: 810 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(5500);
  const token = "v2+İzmir.7";
  const query = token.toUpperCase();
  const branch = (suffix) =>
    `feature/${"catalog/".repeat(8)}${token}-${suffix}`;
  const threads = [
    ["Release notes", "/project", "active", branch("one")],
    ["Review session", "/project", "idle", branch("two")],
    ["Packaging", "/other", "idle", branch("three")],
    ["Build checks", "/project", "idle", "fix/v22İzmirX7"],
    ["Documentation", "/project", "idle", null],
    ["Waiting for review", "/project", "active", branch("four")],
    ["Review the same checkout", "/project", "idle", "release/inbox-redesign"],
    ["Review the same checkout", "/project", "idle", "feature/touch-selection"],
    ["Detached checkout", "/project", "idle", null],
    ["Unnamed branch", "/project", "idle", "   "],
  ].map(([name, cwd, type, branch], i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    name,
    cwd,
    updatedAt: i === 2 ? undefined : 1700000000 - i,
    status: {
      type,
      activeFlags: i === 5 ? ["waitingOnUserInput"] : [],
    },
    ...(branch && { gitInfo: { branch } }),
  }));
  threads[8].gitInfo = { sha: "a".repeat(40), branch: null };
  const ids = threads.map((thread) => thread.id);
  const errors = [],
    searches = [];
  let releaseSearch;
  page.on("pageerror", (error) => errors.push(error.message));
  const tap = (node) => (phone ? node.tap() : node.click());
  const row = (i) => page.locator(`.session-row[data-thread-id="${ids[i]}"]`);
  const count = (n) =>
    page
      .locator("#catalog-match-count")
      .getByText(`${n} ${n === 1 ? "match" : "matches"}`, {
        exact: true,
      })
      .waitFor();
  const input = page.locator("#query");
  const chooser = page.locator("#navigator[open]");
  const options = chooser.locator("#navigator-list .navigator-option");
  const hit = (name) => options.filter({ hasText: name });
  const search = chooser.getByRole("combobox");
  const wholeMatch = (node) =>
    node.evaluate((mark) => {
      const text = mark.getBoundingClientRect();
      const box = mark.closest(".snippet-line, small").getBoundingClientRect();
      return (
        text.width > 0 &&
        text.left >= box.left - 0.5 &&
        text.right <= box.right + 0.5
      );
    });
  try {
    await fixture(ids, ({ peer, id, method, params }) => {
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "web/preferences/get") {
        send({
          colorScheme: "system",
          palette: "github",
          sessionColors: {
            [ids[0]]: "blue",
            [ids[2]]: "blue",
            [ids[5]]: "rose",
          },
        });
      } else if (method === "thread/list") {
        send({
          data:
            params.archived || params.sectionId || params.sourceKinds?.length
              ? []
              : threads,
          nextCursor: null,
        });
      } else if (method === "thread/resume" && params.threadId === ids[7]) {
        send({
          thread: { ...threads[7], gitInfo: null },
          initialTurnsPage: { data: [], nextCursor: null },
        });
      } else if (method === "thread/search") {
        searches.push(params.searchTerm);
        releaseSearch = () =>
          send({
            data: [
              {
                thread: { ...threads[0], gitInfo: null },
                snippet: "Saved text",
              },
              { thread: { ...threads[1], gitInfo: { branch: null } } },
              { thread: threads[4], snippet: "Indexed branch discussion" },
            ],
            nextCursor: null,
          });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await row(0).waitFor();
    await row(5).locator('[data-status="input"]').waitFor();
    for (const i of [6, 7]) {
      const name = threads[i].gitInfo.branch;
      const badge = row(i).locator(".row-branch");
      await badge.waitFor();
      assert.equal(
        await badge.getAttribute("title"),
        `Recorded Git branch: ${name}`,
      );
      const accessible = await row(i).ariaSnapshot();
      assert(
        accessible.includes(name) && accessible.includes("Recorded Git branch"),
      );
      const visible = await badge.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const row = node.closest(".session-row").getBoundingClientRect();
        return (
          box.width > 0 &&
          box.left >= row.left - 1 &&
          box.right <= row.right + 1
        );
      });
      assert(visible, `The recorded branch should fit in its ${width}px row`);
    }
    for (const i of [4, 8, 9])
      assert.equal(await row(i).locator(".row-branch").count(), 0);
    await page.evaluate(() =>
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async (value) => (window.copiedBranch = value) },
      }),
    );
    for (const i of [6, 7]) {
      await tap(row(i));
      await page.locator("#message").fill("/status");
      await page.locator("#message").press("Enter");
      const status = page.getByRole("dialog", { name: "Session status" });
      await tap(status.getByRole("tab", { name: "Details" }));
      const copy = status.getByRole("button", {
        name: "Copy Recorded Git branch",
      });
      if (i === 6) {
        await tap(copy);
        assert.equal(
          await page.evaluate(() => window.copiedBranch),
          threads[i].gitInfo.branch,
        );
      } else assert.equal(await copy.count(), 0);
      await page.keyboard.press("Escape");
      await tap(page.locator("#back"));
    }
    assert.equal(
      await row(0).locator('.snippet-line[title^="feature/"]').count(),
      0,
    );
    await input.fill(query);
    await count(4);
    const mark = row(0).locator(".snippet-line mark");
    assert.equal(await mark.innerText(), token);
    assert(await row(0).locator(".row-branch").isHidden());
    assert(
      await wholeMatch(mark),
      `Catalog branch match clipped at ${width}px`,
    );
    assert.equal(
      await row(0).locator(".snippet-line").first().getAttribute("title"),
      branch("one"),
    );
    await row(3).waitFor({ state: "hidden" });
    await tap(page.getByRole("button", { name: /^Filter by session color/ }));
    await tap(page.getByRole("menuitemradio", { name: "Blue", exact: true }));
    await count(2);
    await tap(page.locator("#filter-directory"));
    await tap(page.getByRole("button", { name: "/project", exact: true }));
    await count(1);
    await tap(page.locator('#filters [data-filter="attention"]'));
    await count(0);
    await tap(page.locator('#filters [data-filter="working"]'));
    await count(1);
    await row(0).locator("mark").waitFor();
    assert.deepEqual(searches, []);

    threads[0].gitInfo.branch = branch("renamed");
    await tap(page.locator("#refresh"));
    await row(0)
      .locator(`.snippet-line[title="${branch("renamed")}"]`)
      .waitFor();
    assert.equal(await mark.innerText(), token);
    if (process.env.BRANCH_SEARCH_SCREENSHOTS)
      await page.screenshot({
        path: `${process.env.BRANCH_SEARCH_SCREENSHOTS}/${width}-catalog.png`,
      });
    await tap(page.locator("#switch-session"));
    await search.fill(query);
    const matching = hit(threads[0].name);
    const reason = matching.locator("small").filter({ hasText: "Branch ·" });
    await reason.locator("mark").waitFor();
    assert.equal(await reason.locator("mark").innerText(), token);
    assert.equal(await reason.getAttribute("title"), branch("renamed"));
    assert.equal(await options.count(), 4);
    await page.waitForFunction(
      () => document.getElementById("navigator-more").disabled,
    );
    assert(releaseSearch);
    releaseSearch();
    await hit("Indexed branch discussion").waitFor();
    assert.equal(await options.count(), 5);
    if (process.env.BRANCH_SEARCH_SCREENSHOTS)
      await page.screenshot({
        path: `${process.env.BRANCH_SEARCH_SCREENSHOTS}/${width}-switcher.png`,
      });
    for (const [i, suffix] of [
      [0, "renamed"],
      [1, "two"],
      [2, "three"],
      [5, "four"],
    ]) {
      const detail = hit(threads[i].name).locator(".option-name small");
      assert.equal(await detail.getAttribute("title"), branch(suffix));
      assert.equal(await detail.locator("mark").innerText(), token);
      assert(
        await wholeMatch(detail.locator("mark")),
        `Branch match clipped in the switcher at ${width}px`,
      );
    }
    assert.deepEqual(searches, [query]);
    await search.press("Escape");
    if (!phone) {
      for (const [scope, i] of [
        ["working", 0],
        ["attention", 5],
      ]) {
        await tap(page.locator(`#session-activity [data-scope="${scope}"]`));
        await search.fill(query);
        assert.equal(
          await hit(threads[i].name).locator("mark").innerText(),
          token,
        );
        assert.equal(await options.count(), 1);
        await search.press("Escape");
      }
    }
    assert.deepEqual(searches, [query]);
    threads[0].gitInfo.branch = null;
    await tap(page.locator("#refresh"));
    await count(0);
    await input.fill("Release notes");
    await row(0).locator(".row-title mark").waitFor();
    assert.equal(await row(0).locator(".snippet-line mark").count(), 0);
    assert.equal(await row(0).locator(".row-branch").count(), 0);
    assert.deepEqual(errors, []);
    console.log(
      `${width}px ${phone ? "touch" : "desktop"} branch search preserved filtered matches, live branch changes and saved search results.`,
    );
  } finally {
    await page.close();
  }
}
if (require.main === module)
  (async () => {
    const browser = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      for (const width of [1360, 320]) await verify(browser, width);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
