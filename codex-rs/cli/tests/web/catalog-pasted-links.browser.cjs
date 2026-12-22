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
  const copiedRows = rows.slice(0, 13);
  const [cold, first, second] = copiedRows;
  const last = copiedRows.at(-1);
  const titles = copiedRows.map((row) => row.name);
  const opened = [],
    searches = [],
    lookups = [];
  let hold = false,
    release,
    gone = false,
    retryId;
  const link = (row) => `${origin}/?thread=${row.id}`;
  const copied = copiedRows.map(link).join("\n");
  const copiedIds = copiedRows.map(row => row.id).join("\n");
  const idBatches = [];
  const activate = (node) => (phone ? node.tap() : node.press("Enter"));
  const root = page.locator("#navigator[open]"),
    list = page.locator("#query"),
    input = root.locator("#navigator-search"),
    picker = root.getByRole("listbox", { name: "Choose a linked session" });
  const options = root.getByRole("option"),
    names = () => options.locator("strong").allTextContents();
  const entry = (row) =>
    page.locator(`.session-row[data-thread-id="${row.id}"]`);
  const selected = (row) =>
    root
      .locator('[role="option"][aria-selected="true"]')
      .getByText(row.name, { exact: true });
  async function paste(field, expected = copied) {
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
      expected,
    );
    assert.equal(await field.inputValue(), expected.replaceAll("\n", " "));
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
          idBatches.push(ids);
          assert(params.currentAccountOnly && !params.archived);
          if (retryId && ids.includes(retryId)) {
            peer.send(
              JSON.stringify({ id, error: { code: -32000, message: "Retry" } }),
            );
            return true;
          }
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
    for (const row of [second, cold, first, ...copiedRows.slice(3)])
      await activate(entry(row));
    const copySelected = async (action, feedback) => {
      await activate(page.locator("#selection-actions"));
      await activate(
        page.getByRole("menuitem", { name: action, exact: true }),
      );
      const fallback = page.getByRole("dialog", {
        name: "Clipboard unavailable",
      });
      await page
        .getByText(feedback, { exact: true })
        .or(fallback)
        .waitFor();
      if (await fallback.isVisible()) {
        await fallback.getByRole("textbox").press("Control+c");
        await activate(
          fallback.getByRole("button", { name: "Close", exact: true }),
        );
      }
    };
    await copySelected("Copy session IDs", "13 session IDs copied");
    await paste(list, copiedIds);
    const byIds = page.getByRole("button", { name: "Find sessions by ID", exact: true });
    await activate(byIds);
    await root.getByRole("listbox", { name: "Choose a session by ID" }).waitFor();
    assert.deepEqual(await names(), titles);
    assert.deepEqual(searches, []);
    assert.deepEqual(opened, []);
    await page.keyboard.press("Escape");
    await list.fill("");
    const toggle = page.locator("#select-sessions");
    if (await toggle.getAttribute("aria-pressed") !== "true") await activate(toggle);
    for (const row of copiedRows)
      if (await entry(row).getAttribute("aria-pressed") !== "true") await activate(entry(row));
    await activate(page.locator("#switch-session"));
    const beforeBatch = idBatches.length;
    const unloaded = rows.slice(-10).reverse();
    await input.fill(unloaded.map(row => row.id).join(" "));
    await root.getByText("10 of 10 sessions found.", { exact: true }).waitFor();
    assert.deepEqual(await names(), unloaded.map(row => row.name));
    assert.deepEqual(idBatches.slice(beforeBatch), [unloaded.map(row => row.id)]);
    await page.keyboard.press("Escape");
    await copySelected(
      "Copy links as Markdown",
      "13 session links copied as Markdown",
    );
    const markdown = copiedRows
      .map((row) => `- [${row.name}](${link(row)})`)
      .join("\n");
    await activate(page.locator("#switch-session"));
    await paste(input, markdown);
    await options.getByText(cold.name, { exact: true }).waitFor();
    assert.deepEqual(await names(), titles);
    assert.deepEqual(searches, []);
    assert.deepEqual(opened, []);
    await page.keyboard.press("Escape");
    await copySelected("Copy session links", "13 session links copied");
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
    await picker.waitFor();
    assert(await input.isHidden());
    assert(await root.getByRole("button", { name: "Archived" }).isHidden());
    for (let i = 0; !release && i < 100; i++) await page.waitForTimeout(40);
    assert(release, "The chooser requested the older session");
    await selected(first).waitFor();
    assert.deepEqual(await names(), titles.slice(1));
    await page.keyboard.press("ArrowDown");
    await selected(second).waitFor();
    await page.keyboard.press("End");
    await selected(last).waitFor();
    release();
    await options.getByText(cold.name, { exact: true }).waitFor();
    assert.deepEqual(await names(), titles);
    await selected(last).waitFor();
    assert(
      await picker.evaluate((box) => {
        const option = box.querySelector('[aria-selected="true"]');
        return (
          box === document.activeElement &&
          box.getAttribute("aria-activedescendant") === option.id &&
          option.getBoundingClientRect().bottom <=
            box.getBoundingClientRect().bottom + 1
        );
      }),
    );
    await page.keyboard.press("Home");
    await selected(cold).waitFor();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await selected(second).waitFor();
    assert.deepEqual(opened, []);
    if (phone) await options.getByText(second.name, { exact: true }).tap();
    else await page.keyboard.press("Enter");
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
    await activate(find);
    await picker.waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#catalog-lookup:focus").waitFor();
    await activate(page.locator("#switch-session"));
    await root.getByRole("button", { name: "Archived" }).waitFor();
    assert(await input.evaluate((field) => field === document.activeElement));
    await paste(input);
    const old = options.getByText(cold.name, { exact: true });
    await old.waitFor();
    gone = true;
    if (phone) await old.tap();
    else await old.click();
    await root
      .getByText(/12 of 13 linked sessions found\. 1 not found\./)
      .waitFor();
    assert.deepEqual(await names(), titles.slice(1));
    assert.deepEqual(opened, [second.id]);
    await input.press("Escape");
    const later = rows.at(-1);
    retryId = later.id;
    await list.fill([first, later].map(link).join(" "));
    await activate(find);
    const retry = root.getByRole("button", { name: "Retry link lookup" });
    await retry.waitFor();
    retryId = null;
    await retry.focus();
    await page.keyboard.press("Enter");
    await options.getByText(later.name, { exact: true }).waitFor();
    assert(await picker.evaluate((box) => box === document.activeElement));
    await page.keyboard.press("Escape");
    const unsafe = `For review ${link(first)}#token=fixture`;
    await list.fill(unsafe);
    assert(await find.isHidden());
    assert(await page.locator("#catalog-lookup").isHidden());
    assert(await page.locator("#search-all-sessions").isHidden());
    await list.press("Enter");
    assert.equal(await root.count(), 0);
    await activate(page.locator("#switch-session"));
    await input.fill(unsafe);
    await root
      .getByText(/Copy session links or Copy links as Markdown/)
      .waitFor();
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
