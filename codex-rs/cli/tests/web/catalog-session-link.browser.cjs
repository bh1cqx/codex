const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { backend } = require("./side-conversations.browser.cjs");
const { deferFilterReveal } = require("./catalog-filter-reveal.cjs");

async function check(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 800 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(5000);
  const reveal = await deferFilterReveal(page);
  const app = backend();
  const sessions = Array.from({ length: 47 }, (_, i) => ({
    id: `f0000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    name: `Sketch ${i}`,
    source: "cli",
    cwd: "/studio",
    status: { type: "notLoaded" },
    updatedAt: 1000 - i,
    ephemeral: false,
    canAcceptDirectInput: true,
  }));
  const main = {
    ...sessions[0],
    id: "00000000-0000-4000-8000-000000000001",
    name: "Parent example",
    cwd: "/workspace/sample",
    updatedAt: 1,
  };
  const side = {
    ...main,
    id: "00000000-0000-4000-8000-000000000003",
    name: "Existing side",
    attachedToThreadId: main.id,
    threadSource: "tui_side_chat",
    path: "/store/sessions/side.jsonl",
  };
  const searches = [],
    focusedLookups = [],
    sideRequests = [];
  let fresh = true,
    child = side,
    hold,
    socket;
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (s) => {
            window.copied = s;
          },
        },
      });
    });
    await fixture([], (q) => {
      const { method, id, params, peer } = q;
      socket = peer;
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "codex/0.174.0" });
      else if (method === "thread/list") {
        const ids = params.includedThreadIds;
        if (ids?.includes(main.id)) {
          focusedLookups.push(params);
          assert.equal(params.currentAccountOnly, true);
          assert.equal(params.archived, false);
          assert.equal(params.useStateDbOnly, true);
          assert.deepEqual(ids, [main.id]);
          assert.equal(params.limit, 1);
        }
        const ordinary = fresh ? [main, ...sessions] : [...sessions, main];
        const rows = ordinary.filter(
          (r) =>
            !params.sectionId &&
            !params.archived &&
            (!params.cwd || r.cwd === params.cwd) &&
            (!ids || ids.includes(r.id)) &&
            (!params.sourceKinds?.length ||
              params.sourceKinds.includes(r.source)),
        );
        const start = Number(params.cursor || 0),
          end = start + params.limit;
        send({
          data: rows.slice(start, end),
          nextCursor: end < rows.length ? String(end) : null,
        });
      } else if (method === "web/catalog/linkedSide") {
        sideRequests.push(params);
        assert.deepEqual(Object.keys(params).sort(), [
          "sideThreadId",
          "threadId",
        ]);
        const result =
          child?.id === params.sideThreadId &&
          child.attachedToThreadId === params.threadId &&
          !child.archived
            ? {
                id: child.id,
                attachedToThreadId: child.attachedToThreadId,
                name: child.name,
              }
            : null;
        const reply = () => send({ side: result });
        if (hold) {
          hold(reply);
          hold = null;
        } else reply();
      } else if (method === "thread/search") {
        searches.push(params.searchTerm);
        send({ data: [], nextCursor: null });
      } else return app.handle(q);
      return true;
    })(page.context());
    const click = (n) => (phone ? n.tap() : n.click());
    const btn = (name) => page.getByRole("button", { name, exact: true });
    const catalog = page.locator("#catalog"),
      query = page.locator("#query"),
      picker = page.locator("#navigator[open]"),
      input = picker.locator("#navigator-search");
    const findMain = btn("Find linked session"),
      findSide = btn("Find linked side chat");
    const resumptions = () =>
      app.rpc
        .filter((q) => q.method === "thread/resume")
        .map((q) => q.params.threadId);
    async function backToResult(url, title) {
      await click(page.locator("#back"));
      await catalog
        .locator("button:focus")
        .getByText(title, { exact: true })
        .waitFor();
      assert.equal(await query.inputValue(), url);
    }
    async function copy(menu) {
      await click(
        page
          .locator(menu)
          .getByRole("menuitem", { name: "Copy session link", exact: true }),
      );
      return page.evaluate(() => window.copied);
    }
    await page.goto(origin + "/#token=test");
    const mainEntry = page.locator(`#session-entry-${main.id}`);
    const more = mainEntry.locator(".row-more");
    await reveal.hold();
    await click(more);
    await reveal.release();
    const mainLink = await copy("#row-menu");
    if (!phone) {
      await catalog.evaluate((list) => { list.scrollTop = 0; });
      await page.locator("#catalog-filter-jump").waitFor({ state: "hidden" });
      await reveal.hold();
      await more.scrollIntoViewIfNeeded();
      const box = await more.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await reveal.release();
      await page.mouse.up();
      assert.equal(await copy("#row-menu"), mainLink);
    }
    await click(mainEntry.locator(".session-row"));
    await click(page.locator("#side-conversations"));
    await click(
      page
        .locator(`#side-chat-list [data-side-id="${side.id}"]`)
        .locator("..")
        .locator(".side-more"),
    );
    const sideLink = await copy("#side-row-menu");
    assert.equal(mainLink, `${origin}/?thread=${main.id}`);
    assert.equal(sideLink, `${mainLink}&side=${side.id}`);
    if (!phone) {
      await page.goto(origin + "/#token=test");
      await mainEntry.waitFor();
      const turnLink = sideLink + "&focusTurn=saved-side";
      const row = catalog.locator(".linked-session-result");
      async function reserve(link = turnLink) {
        await query.fill("");
        await query.fill(link);
        await click(findSide);
        await row.waitFor();
        const checked = focusedLookups.length;
        const waiting = new Promise((resolve) => {
          hold = resolve;
        });
        const [tab, reply] = await Promise.all([
          page.context().waitForEvent("page", { timeout: 5000 }),
          waiting,
          row.click({ button: "middle" }),
        ]);
        assert(focusedLookups.length > checked);
        await tab.getByText("Checking session link…").waitFor();
        assert.equal(tab.url(), "about:blank");
        assert(await tab.evaluate(() => window.opener === null));
        return { tab, reply };
      }
      const markdownLink = `[Read the saved turn](${turnLink})`;
      const opened = await reserve(markdownLink);
      assert.equal(await opened.tab.evaluate(() => sessionStorage.length), 0);
      opened.reply();
      await opened.tab
        .locator("[data-catchup-target][data-linked-turn]")
        .waitFor();
      const target = new URL(opened.tab.url());
      assert.deepEqual(Object.fromEntries(target.searchParams), {
        thread: main.id,
        side: side.id,
        focusTurn: "saved-side",
        view: "session",
      });
      assert.equal(await opened.tab.evaluate(() => document.referrer), "");
      assert.equal(await query.inputValue(), markdownLink);
      assert.equal(new URL(page.url()).search, "");
      assert(await row.evaluate((button) => button === document.activeElement));
      await opened.tab.close();

      const readerMoved = await reserve();
      await query.focus();
      readerMoved.reply();
      await readerMoved.tab.locator("[data-linked-turn]").waitFor();
      assert(await query.evaluate((input) => input === document.activeElement));
      await readerMoved.tab.close();

      const visits = resumptions().length;
      const changed = await reserve();
      await changed.tab.goto("about:blank#reading");
      await query.fill("");
      changed.reply();
      await mainEntry.waitFor();
      assert.equal(changed.tab.url(), "about:blank#reading");
      await changed.tab.close();

      const stale = await reserve();
      const canceled = stale.tab.waitForEvent("close");
      await query.fill(sideLink + "&focusTurn=another-turn");
      await canceled;
      stale.reply();
      await mainEntry.waitFor({ state: "hidden" });
      assert.equal(resumptions().length, visits);
      await query.fill("");
      await mainEntry.waitFor();
    }
    fresh = false;
    await page.goto("about:blank");
    await page.goto(origin + "/#token=test");
    await catalog.getByText(sessions[0].name, { exact: true }).waitFor();
    assert.equal(await mainEntry.count(), 0);
    app.rpc.length = 0;
    app.opened.length = 0;
    focusedLookups.length = 0;

    await query.fill(mainLink);
    await findMain.waitFor();
    assert.equal(focusedLookups.length, 0);
    await query.press("Enter");
    const mainResult = catalog.getByText(main.name, { exact: true });
    await mainResult.waitFor();
    assert.deepEqual(resumptions(), []);
    if (phone) await click(mainResult);
    else await query.press("Enter");
    await page
      .locator("#messages")
      .getByText("Parent reference only", { exact: true })
      .waitFor();
    assert.deepEqual(resumptions(), [main.id]);
    await backToResult(mainLink, main.name);
    await query.fill(sideLink);
    await findSide.waitFor();
    await click(findSide);
    const sideResult = catalog.getByText(side.name, { exact: true });
    await sideResult.waitFor();
    const detail = catalog.getByText(`Side chat · ${main.name}`, {
      exact: true,
    });
    assert(
      await detail.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
      "The linked result has room for its parent name",
    );
    assert(sideRequests.length);
    assert.equal(app.opened.length, 0);
    if (phone) await click(sideResult);
    else {
      await query.focus();
      await query.press("Enter");
    }
    await page
      .locator("#messages")
      .getByText("Saved side response", { exact: true })
      .waitFor();
    assert.equal(new URL(page.url()).searchParams.get("side"), side.id);
    assert.deepEqual(
      app.opened.map((q) => [q.threadId, q.sideThreadId]),
      [[main.id, side.id]],
    );
    await backToResult(sideLink, side.name);
    await query.fill("");
    await click(page.locator("#switch-session"));
    await input.fill(`[Read the side chat](${sideLink})`);
    await picker
      .getByRole("option")
      .getByText(side.name, { exact: true })
      .waitFor();
    assert.equal(await picker.getByRole("option").count(), 1);
    await input.press("Enter");
    await page
      .locator("#messages")
      .getByText("Saved side response", { exact: true })
      .waitFor();
    assert.equal(app.opened.at(-1).sideThreadId, side.id);
    await click(page.locator("#back"));

    await click(btn("Filter by working directory"));
    await click(btn("/studio"));
    await query.fill(sideLink);
    const visits = sideRequests.length;
    await click(findSide);
    await btn("Link not found").waitFor();
    assert.equal(await sideResult.count(), 0);
    assert.equal(sideRequests.length, visits);
    await click(page.locator("#clear-directory"));
    for (const absent of [
      null,
      { ...side, attachedToThreadId: sessions[0].id },
      { ...side, archived: true },
    ]) {
      child = absent;
      await query.fill("");
      await query.fill(sideLink);
      await click(findSide);
      await btn("Link not found").waitFor();
      assert.equal(await sideResult.count(), 0);
    }
    child = side;
    await query.fill("");
    await query.fill(sideLink);
    let release;
    hold = (r) => {
      release = r;
    };
    await click(findSide);
    for (let i = 0; !release && i < 100; i++) await page.waitForTimeout(20);
    assert(release);
    await query.fill("Different sketch");
    release();
    await page.waitForTimeout(50);
    assert.equal(await sideResult.count(), 0);
    await query.fill("");
    await query.fill(sideLink);
    await click(findSide);
    await sideResult.waitFor();
    socket.send(
      JSON.stringify({
        method: "thread/archived",
        params: { threadId: side.id },
      }),
    );
    await sideResult.waitFor({ state: "hidden" });

    const review = new URL(sideLink);
    review.searchParams.set("view", "diff");
    review.searchParams.set("diff", "src/review + #.js");
    const selection = JSON.stringify(["saved-side", "src/review + #.js", "a".repeat(64), "QA=="]);
    review.searchParams.set("pick", selection);
    review.searchParams.set("turn", "saved-side");
    review.searchParams.set("scope", "turn");
    const otherReview = new URL(review);
    otherReview.searchParams.set("pick", selection.replace("QA==", "4A=="));
    const open = async (control, expected) => {
      const [tab] = await Promise.all([
        page.context().waitForEvent("page"), click(control),
      ]);
      try {
        await tab.locator("#diff-panel[open]").waitFor();
        await tab.getByText("These selected lines could not be verified in the recorded patch.").waitFor();
        assert.equal(new URL(tab.url()).href, expected.href);
        assert(await tab.evaluate(() => window.opener === null));
        assert.equal(await tab.locator("[data-line-selected]").count(), 0);
        assert(await tab.locator("#diff-ask").isDisabled());
        assert.equal(new URL(page.url()).search, "");
      } finally {
        await tab.close();
      }
    };
    await query.fill(review.href);
    await click(findSide);
    const reviewRow = catalog.locator(".linked-session-result");
    await reviewRow.getByText("Open recorded diff", { exact: true }).waitFor();
    assert((await reviewRow.innerText()).includes("1 row requested · review + #.js"));
    await open(reviewRow, review);
    assert.equal(await query.inputValue(), review.href);
    const bundle = [review, otherReview, review].join(" ");
    await query.fill(bundle);
    await btn("Find linked sessions").waitFor();
    await page.evaluate(urls => {
      window.parsedCatalogUrls = 0;
      const NativeURL = window.URL;
      window.URL = class extends NativeURL {
        constructor(value, ...base) {
          super(value, ...base);
          if (urls.includes(value)) window.parsedCatalogUrls++;
        }
      };
    }, [review.href, otherReview.href]);
    const refresh = btn("Refresh sessions");
    await click(refresh);
    await page.waitForFunction(() => !document.getElementById("refresh").disabled);
    assert.equal(await page.evaluate(() => window.parsedCatalogUrls), 0);
    await click(btn("Find linked sessions"));
    const reviews = picker.getByRole("option");
    await picker.getByText("2 of 2 linked destinations found.").waitFor();
    assert.equal(await reviews.count(), 2);
    assert.match(await reviews.nth(1).innerText(), /Link 2/);
    assert.match(await reviews.nth(0).innerText(), /1 row requested · review \+ #\.js/);
    assert.match(await reviews.nth(1).innerText(), /3 rows requested · review \+ #\.js/);
    await open(reviews.nth(1), otherReview);
    assert(await picker.isVisible());
    await click(picker.locator("#close-navigator"));
    assert.equal(await query.inputValue(), bundle);
    await query.fill(review.href);
    await click(findSide);
    await reviewRow.waitFor();
    child = null;
    const [unavailable] = await Promise.all([
      page.context().waitForEvent("page"), click(reviewRow),
    ]);
    await btn("Link not found").waitFor();
    assert(unavailable.isClosed() || await unavailable.waitForEvent("close").then(() => true));
    child = side;

    const invalid = [
      mainLink.replace(origin, "https://elsewhere.example"),
      mainLink.replace("/?", "/other/?"),
      mainLink + "#token=sample",
      mainLink + "&unknown=1",
      mainLink.replace("://", "://member:key@"),
    ];
    const n = focusedLookups.length;
    for (const url of invalid) {
      await query.fill(url);
      assert(await findMain.isHidden());
      await query.press("Enter");
      assert.equal(await picker.count(), 0);
    }
    await click(page.locator("#switch-session"));
    for (const url of invalid) {
      await input.fill(url);
      await page.waitForTimeout(285);
      assert.equal(await picker.getByRole("option").count(), 0);
    }
    assert.equal(focusedLookups.length, n);
    assert.deepEqual(searches, []);
    const article = "https://docs.example.org/handbook";
    await input.fill(article);
    await picker.getByText("No matching sessions.", { exact: true }).waitFor();
    assert.deepEqual(searches, [article]);
    await input.press("Escape");
    const rejected = mainLink + "#token=sample";
    await query.fill(rejected);
    await page.reload();
    await catalog.getByText(sessions[0].name, { exact: true }).waitFor();
    assert.equal(await query.inputValue(), "");
    assert(
      !(
        await page.evaluate(
          () => sessionStorage.getItem("codex-web-catalog-view") || "",
        )
      ).includes(rejected),
    );
    await page.addInitScript(
      (query) =>
        sessionStorage.setItem(
          "codex-web-catalog-view",
          JSON.stringify({ query }),
        ),
      rejected,
    );
    await page.reload();
    await catalog.getByText(sessions[0].name, { exact: true }).waitFor();
    assert.equal(await query.inputValue(), "");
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
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
