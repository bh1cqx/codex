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
  const count = (n, compact = false) =>
    page
      .locator("#catalog-match-count")
      .getByText(`${n} ${compact ? "found" : n === 1 ? "match" : "matches"}`, {
        exact: true,
      })
      .waitFor();
  const input = page.locator("#query");
  const chooser = page.locator("#navigator[open]");
  const options = chooser.locator("#navigator-list .navigator-option");
  const hit = (name) => options.filter({ hasText: name });
  const search = chooser.locator("#navigator-search");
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
      await page
        .getByRole("button", { name: `Recorded Git branch: ${name}` })
        .waitFor();
      const visible = await page.evaluate((id) => {
        const row = document.querySelector(
          `.session-row[data-thread-id="${id}"]`,
        );
        const badge = row?.querySelector(".row-branch");
        if (!badge) return false;
        const box = badge.getBoundingClientRect();
        const bounds = row.getBoundingClientRect();
        return (
          box.width > 0 &&
          box.left >= bounds.left - 1 &&
          box.right <= bounds.right + 1
        );
      }, ids[i]);
      assert(visible, `The recorded branch should fit in its ${width}px row`);
    }
    for (const i of [4, 8, 9])
      assert.equal(await row(i).locator(".row-branch").count(), 0);
    await page.evaluate(() =>
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (value) => {
            if (window.holdBranchCopy)
              return new Promise((_, reject) => {
                window.denyBranchCopy = () => reject(new Error("Clipboard unavailable"));
              });
            window.copiedBranch = value;
          },
        },
      }),
    );
    const menu = page.locator("#row-menu");
    const copyBranch = menu.getByRole("menuitem", { name: "Copy Git branch", exact: true });
    for (const i of [0, 1, 8, 9]) {
      if (phone) {
        await page.locator(`#session-entry-${ids[i]} .row-more`).tap();
      } else {
        await row(i).press("Shift+F10");
      }
      await menu.waitFor();
      if (i < 2) {
        if (phone) await copyBranch.tap();
        else await copyBranch.press("Enter");
        assert.equal(await page.evaluate(() => window.copiedBranch), threads[i].gitInfo.branch);
        assert.equal(new URL(page.url()).searchParams.get("thread"), null);
      } else {
        assert.equal(await copyBranch.count(), 0);
        await page.keyboard.press("Escape");
      }
    }
    await page.evaluate(() => { window.holdBranchCopy = true; });
    const more = (i) => page.locator(`#session-entry-${ids[i]} .row-more`);
    await tap(more(0));
    await tap(copyBranch);
    await page.waitForFunction(() => Boolean(window.denyBranchCopy));
    await tap(more(1));
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      window.holdBranchCopy = false;
      window.denyBranchCopy();
    });
    assert.equal(
      await page.getByRole("dialog", { name: "Clipboard unavailable" }).isVisible(),
      false,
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
    await count(4, phone);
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
    assert.equal(
      await matching.locator('[title^="Recorded Git branch:"]').count(),
      0,
    );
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
        await hit(threads[i].name)
          .locator(
            `[title=${JSON.stringify(`Recorded Git branch: ${threads[i].gitInfo.branch}`)}]`,
          )
          .waitFor();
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
async function verifyUnfilteredPicker(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 800 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(5000);
  const title = "Same checkout report";
  const prefix = `release/${"quarterly-reconciliation/".repeat(4)}`;
  const sessions = ["north", "south", null, " ", "HEAD"].map((suffix, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    name: i < 2 ? title : `Other report ${i}`,
    cwd: "/workspace/reports",
    updatedAt: 1790000000 - i,
    source: "cli",
    gitInfo: { branch: i < 2 ? prefix + suffix : suffix },
    status: { type: "idle" },
    canAcceptDirectInput: true,
  }));
  const opened = [];
  try {
    await fixture([], ({ peer, id, method, params }) => {
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "codex/0.174.0" });
      else if (method === "web/preferences/get")
        send({ palette: "github", mobileFontSizes: { other: 24 } });
      else if (method === "thread/list")
        send({
          data:
            params.archived || params.sectionId || params.sourceKinds?.length
              ? []
              : sessions,
          nextCursor: null,
        });
      else if (method === "thread/search") {
        send({
          data: [
            {
              thread: {
                ...sessions[0],
                gitInfo: { branch: "old-index-value" },
              },
              snippet: "Saved matching report",
            },
          ],
          nextCursor: null,
        });
      } else if (method === "thread/resume") {
        opened.push(params.threadId);
        send({
          thread: sessions.find((session) => session.id === params.threadId),
          initialTurnsPage: { data: [], nextCursor: null },
        });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    const activate = (node) => (phone ? node.tap() : node.press("Enter"));
    await activate(page.locator("#switch-session"));
    const picker = page.locator("#navigator[open]"),
      field = picker.locator("#navigator-search");
    const option = (session) =>
      picker
        .locator(".navigator-option")
        .filter({ hasText: session.name })
        .nth(session === sessions[1] ? 1 : 0);
    for (const session of sessions.slice(0, 2)) {
      const branch = session.gitInfo.branch;
      const marker = option(session).locator(
        `[title=${JSON.stringify(`Recorded Git branch: ${branch}`)}]`,
      );
      await assert.doesNotReject(
        marker.waitFor(),
        "The session picker should show the recorded branch with an empty search",
      );
      assert((await option(session).ariaSnapshot()).includes(branch));
      assert((await option(session).innerText()).includes(session.cwd));
      await marker.scrollIntoViewIfNeeded();
      const suffixVisible = await marker.evaluate((label) => {
        const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
          if (!text.data.includes("quarterly-reconciliation")) continue;
          const range = document.createRange();
          range.setStart(text, text.length - 5);
          range.setEnd(text, text.length);
          const box = range.getBoundingClientRect();
          return (
            box.width > 0 &&
            [box.left + 1, box.right - 1].every((x) =>
              label.contains(
                document.elementFromPoint(x, box.top + box.height / 2),
              ),
            )
          );
        }
        return false;
      });
      assert(
        suffixVisible,
        `Both ends of ${branch.slice(-5)} must be visibly painted`,
      );
    }
    for (const session of sessions.slice(2))
      assert.equal(
        await option(session)
          .locator('[title^="Recorded Git branch:"]')
          .count(),
        0,
      );
    await field.fill(title);
    await page.waitForFunction(
      () =>
        document.querySelectorAll("#navigator-list .navigator-option")
          .length === 2,
    );
    assert.equal(
      await option(sessions[1])
        .locator("[title^='Recorded Git branch:']")
        .count(),
      1,
    );
    const first = option(sessions[0]);
    await first.getByText("Saved matching report", { exact: true }).waitFor();
    const branchMarker = first.locator(".row-branch");
    for (const branch of ["release/renamed", null]) {
      sessions[0].gitInfo.branch = branch;
      await page.locator("#refresh").evaluate((button) => button.click());
      if (branch) {
        await first
          .locator(
            `[title=${JSON.stringify(`Recorded Git branch: ${branch}`)}]`,
          )
          .waitFor();
      } else {
        await branchMarker.waitFor({ state: "detached" });
      }
      assert.equal(await field.inputValue(), title);
      assert.equal(
        await first.getByText("Saved matching report", { exact: true }).count(),
        1,
      );
      assert(!(await first.ariaSnapshot()).includes("old-index-value"));
    }
    assert.deepEqual(opened, []);
    if (phone) await option(sessions[1]).tap();
    else {
      await field.press("ArrowDown");
      await page.waitForFunction(
        (branch) =>
          [
            ...document.querySelectorAll(
              '#navigator-list [aria-selected="true"] [title]',
            ),
          ].some((node) => node.title === `Recorded Git branch: ${branch}`),
        sessions[1].gitInfo.branch,
      );
      await page.keyboard.press("Enter");
    }
    await page.waitForURL(
      (url) => url.searchParams.get("thread") === sessions[1].id,
    );
    assert.deepEqual(opened, [sessions[1].id]);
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
      for (const width of [1360, 320]) {
        await verifyUnfilteredPicker(browser, width === 320);
        await verify(browser, width);
      }
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
