const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, width, scoped = false) {
  const phone = width === 320;
  const page = await browser.newPage({
    viewport: { width, height: 800 },
    hasTouch: phone,
    isMobile: phone,
  });
  page.setDefaultTimeout(4500);
  const rows = ["Study A", "Study B"].map((name, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    name,
    cwd: "/studio",
    updatedAt: 100 - i,
    status: { type: "active", activeFlags: [] },
  }));
  const catalogReads = [],
    savedReads = [];
  let pending, socket;
  async function answer(payload) {
    for (let i = 0; !pending && i < 300; i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert(pending, "A native list request should be pending");
    pending(payload);
    pending = null;
  }
  const data = (data) => ({ result: { data, nextCursor: null } });
  const finder = page.locator("#navigator[open]");
  const input = finder.locator("#navigator-search"),
    status = finder.getByRole("status");
  const options = finder.getByRole("option"),
    retry = finder.getByRole("button", { name: /retry/i });
  const use = (button) => (phone ? button.tap() : button.press("Enter"));
  try {
    await fixture([], ({ method, peer, params, id }) => {
      if (method === "thread/search") savedReads.push(params);
      if (method !== "thread/list") return false;
      const send = (payload) => peer.send(JSON.stringify({ id, ...payload }));
      if (
        params.sectionId ||
        params.sourceKinds?.length ||
        params.includedThreadIds
      )
        send(data([]));
      else {
        socket = peer;
        catalogReads.push(params);
        pending = send;
      }
      return true;
    })(page);
    await page.goto(`${origin}/#token=test`);
    await page
      .locator("#list-empty")
      .filter({ hasText: /loading/i })
      .waitFor();
    if (scoped) {
      await use(page.locator('#session-activity [data-scope="working"]'));
      await input.fill("Study");
    } else await use(page.locator("#switch-session"));
    assert.match(
      await status.innerText(),
      /loading/i,
      "The Finder should say it is loading sessions",
    );
    assert.equal(await options.count(), 0);
    const error = {
      error: { code: -32000, message: "Fixture catalog unavailable" },
    };
    await answer(error);
    await retry.waitFor();
    assert.match(await status.innerText(), /fail|could not|unavailable/i);
    const before = catalogReads.length;
    await use(retry);
    await status.filter({ hasText: /loading/i }).waitFor();
    await answer(data([]));
    await status.filter({ hasText: /no (?:matching )?sessions/i }).waitFor();
    assert.equal(
      catalogReads.length,
      before + 1,
      "Retry should issue one catalog read",
    );
    assert.deepEqual(
      catalogReads.at(-1),
      catalogReads[0],
      "Retry should reload the same first catalog page",
    );
    assert.deepEqual(savedReads, []);
    assert.equal(await input.inputValue(), scoped ? "Study" : "");
    assert(await input.evaluate((el) => el === document.activeElement));
    assert(await retry.isHidden());

    const reconnect = async () => {
      await socket.close({ code: 1000 });
      await page.locator('#connection[data-state="disconnected"]').waitFor();
      await status
        .filter({ hasText: /offline|disconnect|reconnect|waiting for/i })
        .waitFor();
      assert(await retry.isHidden());
    };
    await reconnect();
    await answer(data(rows));
    await options.filter({ hasText: rows[0].name }).waitFor();
    await input.press("ArrowDown");
    const selected = options.and(page.locator('[aria-selected="true"]'));
    assert.equal(await selected.locator("strong").innerText(), rows[1].name);
    await answer(error);
    await retry.waitFor();
    assert.match(await status.innerText(), /fail|could not|unavailable/i);
    assert.equal(await selected.locator("strong").innerText(), rows[1].name);
    await reconnect();
    assert.equal(await selected.locator("strong").innerText(), rows[1].name);
    await answer(
      data([{ ...rows[1], name: "Study B revised", updatedAt: 200 }, rows[0]]),
    );
    await selected.getByText("Study B revised", { exact: true }).waitFor();
    assert.equal(
      await input.getAttribute("aria-activedescendant"),
      await selected.getAttribute("id"),
    );
    assert.equal(await input.inputValue(), scoped ? "Study" : "");
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const [width, scoped] of [
      [1280, false],
      [320, false],
      [1280, true],
    ]) {
      try {
        await verify(browser, width, scoped);
      } catch (error) {
        console.error(width, scoped ? "Working" : "All", error);
        process.exitCode = 1;
      }
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
