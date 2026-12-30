const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { deferFilterReveal } = require("./catalog-filter-reveal.cjs");

const sessions = Array.from({ length: 153 }, (_, i) => ({
  id: `00000000-1000-4000-8000-${String(i + 1).padStart(12, "0")}`,
  name: i < 90 ? `Recent report ${i}` : `Cedar release ${i - 89}`,
  cwd: "/studio",
  source: "cli",
  status: { type: "idle" },
  ephemeral: false,
  canAcceptDirectInput: true,
  updatedAt: 1000 - i,
}));

sessions[31].gitInfo = { branch: "topic/local-search-only" };

async function verify(browser, phone, scrollWhileLoading = false) {
  const page = await browser.newPage({
    viewport: { width: phone ? 390 : 1280, height: phone ? 844 : 820 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(5000);
  const requests = [];
  let waitPage;
  await fixture([], ({ id, peer, method, params }) => {
    const send = (result) => peer.send(JSON.stringify({ id, result }));
    if (method === "initialize") send({ userAgent: "codex/0.174.0" });
    else if (method === "thread/list") {
      const { searchTerm, cursor, limit } = params;
      requests.push(params);
      const hits =
        params.archived || params.sectionId || params.sourceKinds?.length
          ? []
          : sessions.filter(
              (s) =>
                (!searchTerm || s.name.includes(searchTerm)) &&
                (!params.includedThreadIds ||
                  params.includedThreadIds.includes(s.id)),
            );
      const first = Number(cursor) || 0,
        end = first + limit;
      const answer = () =>
        send({
          data: hits.slice(first, end),
          nextCursor: end < hits.length ? String(end) : null,
        });
      if (waitPage && searchTerm && cursor && !params.sourceKinds?.length) {
        waitPage(answer);
        waitPage = null;
      } else answer();
    } else return false;
    return true;
  })(page);
  try {
    const activate = (node) => (phone ? node.tap() : node.press("Enter"));
    const query = page.locator("#query"),
      footer = page.locator("#more-sessions");
    const action = (name) => page.getByRole("button", { name, exact: true });
    const row = (i) =>
      page.locator(`.session-row[data-thread-id="${sessions[i].id}"]`);
    const reveal = await deferFilterReveal(page);
    await page.goto(`${origin}/#token=fixture`);
    await row(0).waitFor();
    await query.fill("Cedar");
    await action("Load more sessions").waitFor();
    const size = page.getByRole("combobox", { name: "Sessions per load" });
    await size.selectOption("100");
    await activate(action("Search titles"));
    await row(114).waitFor();
    await action("Load more title matches").waitFor();
    assert(await size.isHidden());
    const before = requests.length;
    const waiting = new Promise((resolve) => {
      waitPage = resolve;
    });
    await reveal.hold();
    await activate(footer);
    const reply = await waiting;
    await footer.and(page.locator('[aria-disabled="true"]')).waitFor();
    assert(await footer.evaluate((n) => n === document.activeElement));
    await reveal.release();
    if (scrollWhileLoading) {
      const catalog = page.locator("#catalog");
      const start = await catalog.evaluate((pane) => pane.scrollTop);
      const bounds = await catalog.boundingBox();
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      await page.mouse.wheel(0, -200);
      await page.waitForFunction(
        (top) => document.getElementById("catalog").scrollTop < top,
        start,
      );
      reply();
      await row(115).waitFor();
      await action("Load more title matches").waitFor();
      assert(await footer.evaluate((node) => node === document.activeElement));
      assert((await catalog.evaluate((pane) => pane.scrollTop)) < start);
      return;
    }
    reply();
    await row(115).and(page.locator(":focus")).waitFor();
    assert(
      requests
        .slice(before)
        .some((r) => r.searchTerm === "Cedar" && r.cursor === "25"),
    );
    assert(
      !requests
        .slice(before)
        .some((r) => !r.searchTerm && !r.sectionId && !r.includedThreadIds),
    );
    await activate(footer);
    await row(140).and(page.locator(":focus")).waitFor();
    assert(await footer.isHidden());
    await action("Titles searched").waitFor();
    await query.fill("");
    await action("Load more sessions").waitFor();
    assert.equal(await size.inputValue(), "100");
    await query.fill("local-search-only");
    await activate(action("Search titles"));
    await action("Titles searched").waitFor();
    await action("Load more sessions").waitFor();
    assert.equal(await row(31).count(), 0);
    await activate(footer);
    await row(31).and(page.locator(":focus")).waitFor();
    assert.equal(await query.inputValue(), "local-search-only");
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
    await verify(browser, false, true);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
