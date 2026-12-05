const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 820 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(6000);
  if (browser.browserType().name() === "chromium")
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"]);
  const rows = Array.from({ length: 45 }, (_, i) => ({
    id: `a7000000-0000-4000-a000-${String(i).padStart(12, "0")}`,
    name: `Drawing ${i}`,
    cwd: "/drawing",
    source: "cli",
    status: { type: "notLoaded" },
    historyMode: "paginated",
    updatedAt: 1800000000 - i,
    canAcceptDirectInput: true,
  }));
  const [cold, first, second] = rows;
  const opened = [],
    searches = [],
    lookups = [];
  let hold = false,
    release,
    gone = false;
  const link = (row) => `${origin}/?thread=${row.id}`;
  const copied = [cold, first, second].map(link).join("\n");
  const activate = (node) => (phone ? node.tap() : node.press("Enter"));
  const root = page.locator("#navigator[open]"),
    list = page.locator("#query"),
    input = root.getByRole("combobox");
  const options = root.getByRole("option"),
    names = () => options.locator("strong").allTextContents();
  const entry = (row) =>
    page.locator(`.session-row[data-thread-id="${row.id}"]`);
  const selected = (row) =>
    root
      .locator('[role="option"][aria-selected="true"]')
      .getByText(row.name, { exact: true });
  async function paste(field) {
    await field.focus();
    await page.evaluate(() => {
      window.lastPaste = null;
    });
    await field.press("Control+a");
    await field.press("Control+v");
    await page.waitForFunction(() => window.lastPaste?.trusted);
    assert.equal(
      (await page.evaluate(() => window.lastPaste)).text.replaceAll(
        "\r\n",
        "\n",
      ),
      copied,
    );
    assert.equal(await field.inputValue(), copied.replaceAll("\n", " "));
  }
  try {
    await page.addInitScript(() =>
      document.addEventListener(
        "paste",
        (e) => {
          window.lastPaste = {
            trusted: e.isTrusted,
            text: e.clipboardData.getData("text/plain"),
          };
        },
        true,
      ),
    );
    await fixture([], ({ id, method, params, peer }) => {
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (params?.searchTerm) searches.push(params.searchTerm);
      if (method === "initialize") send({ userAgent: "fixture/0.174.0" });
      else if (method === "thread/list") {
        const ids = params.includedThreadIds;
        if (ids) {
          lookups.push(...ids);
          assert(params.currentAccountOnly && !params.archived);
        }
        const pool = rows
          .filter(
            (r) =>
              !params.sectionId &&
              !params.archived &&
              (!gone || r !== cold) &&
              (!ids || ids.includes(r.id)) &&
              (!params.sourceKinds.length ||
                params.sourceKinds.includes(r.source)),
          )
          .sort((a, b) => b.updatedAt - a.updatedAt);
        const from = Number(params.cursor || 0),
          data = pool.slice(from, from + params.limit);
        const reply = () =>
          send({
            data,
            nextCursor:
              from + data.length < pool.length
                ? String(from + data.length)
                : null,
          });
        if (hold && ids?.includes(cold.id)) {
          release = reply;
          hold = false;
        } else reply();
      } else if (method === "thread/resume") {
        opened.push(params.threadId);
        send({
          thread: rows.find((r) => r.id === params.threadId),
          initialTurnsPage: { data: [], nextCursor: null },
        });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await activate(page.locator("#select-sessions"));
    for (const row of [second, cold, first]) await activate(entry(row));
    await activate(page.locator("#selection-actions"));
    await activate(
      page.getByRole("menuitem", { name: "Copy session links", exact: true }),
    );
    const fallback = page.getByRole("dialog", {
      name: "Clipboard unavailable",
    });
    await page
      .getByText("3 session links copied", { exact: true })
      .or(fallback)
      .waitFor();
    if (await fallback.isVisible()) {
      await fallback.getByRole("textbox").press("Control+c");
      await activate(
        fallback.getByRole("button", { name: "Close", exact: true }),
      );
    }
    cold.updatedAt = 1;
    await page.reload();
    await entry(first).waitFor();
    assert.equal(await entry(cold).count(), 0);
    hold = true;
    await paste(list);
    assert.equal(lookups.includes(cold.id), false);
    const find = page.getByRole("button", {
      name: "Find linked sessions",
      exact: true,
    });
    if (phone) await activate(find);
    else await list.press("Enter");
    for (let i = 0; !release && i < 100; i++) await page.waitForTimeout(40);
    assert(release, "The chooser requested the older session");
    await selected(first).waitFor();
    assert.deepEqual(await names(), [first.name, second.name]);
    await input.press("ArrowDown");
    await selected(second).waitFor();
    release();
    await options.getByText(cold.name, { exact: true }).waitFor();
    assert.deepEqual(await names(), [cold.name, first.name, second.name]);
    await selected(second).waitFor();
    assert.deepEqual(opened, []);
    if (phone) await options.getByText(second.name, { exact: true }).tap();
    else await input.press("Enter");
    await page.waitForFunction(
      (id) => new URL(location.href).searchParams.get("thread") === id,
      second.id,
    );
    assert.deepEqual(opened, [second.id]);
    await page
      .locator("#conversation-title")
      .filter({ hasText: second.name })
      .waitFor();
    await activate(page.locator("#back"));
    await page.locator("#catalog-lookup:focus").waitFor();
    assert.equal(await list.inputValue(), copied.replaceAll("\n", " "));
    await activate(page.locator("#switch-session"));
    await paste(input);
    const old = options.getByText(cold.name, { exact: true });
    await old.waitFor();
    gone = true;
    if (phone) await old.tap();
    else await old.click();
    await root
      .getByText(/2 of 3 linked sessions found\. 1 not found\./)
      .waitFor();
    assert.deepEqual(await names(), [first.name, second.name]);
    assert.deepEqual(opened, [second.id]);
    await input.press("Escape");
    const unsafe = `For review ${link(first)}#token=fixture`;
    await list.fill(unsafe);
    assert(await find.isHidden());
    assert(await page.locator("#catalog-lookup").isHidden());
    assert(await page.locator("#search-all-sessions").isHidden());
    await list.press("Enter");
    assert.equal(await root.count(), 0);
    await activate(page.locator("#switch-session"));
    await input.fill(unsafe);
    await root.getByText(/Copy session links/).waitFor();
    await input.press("Enter");
    assert.equal(await options.count(), 0);
    await input.fill("https://guide.example/reference");
    await root.getByText("No matching sessions.", { exact: true }).waitFor();
    assert.deepEqual(searches, ["https://guide.example/reference"]);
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
