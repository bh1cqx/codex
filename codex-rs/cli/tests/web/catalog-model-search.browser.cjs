const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, width) {
  const phone = width === 320;
  const page = await browser.newPage({
    viewport: { width, height: 830 },
    hasTouch: phone,
    isMobile: phone,
  });
  page.setDefaultTimeout(4500);
  const model = "Orbit.7+[D]",
    provider = "Harbor+[2]";
  const threads = [
    ["Release notes", model, provider],
    ["Build log", model, "Mountain"],
    ["Meeting notes", "Quartz", provider],
    ["Design brief", "OrbitX777D", "Harborr2"],
    ["Older notes"],
  ].map(([name, model, modelProvider], i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    cwd: "/checkout",
    name,
    model,
    modelProvider,
    updatedAt: 100 - i,
    status: i === 1 ? { type: "active", activeFlags: [] } : { type: "idle" },
  }));
  const row = (i) =>
    page.locator(`.session-row[data-thread-id="${threads[i].id}"]`);
  const query = page.locator("#query"),
    finder = page.locator("#navigator[open]");
  const search = finder.locator("#navigator-search"),
    hits = finder.locator(".navigator-option");
  const hit = (i) => hits.filter({ hasText: threads[i].name });
  const use = (node) => (phone ? node.tap() : node.click());
  const savedCursors = [];
  let socket;
  const update = (i, model, modelProvider) => {
    const thread = threads[i];
    Object.assign(thread, { model, modelProvider });
    socket.send(
      JSON.stringify({
        method: "thread/settings/updated",
        params: {
          threadId: thread.id,
          threadSettings: { cwd: thread.cwd, model, modelProvider },
        },
      }),
    );
  };
  async function detail(container, label, value) {
    const mark = container
      .locator(".snippet-line, .option-name small")
      .filter({ hasText: label })
      .locator("mark");
    await mark.waitFor();
    assert.equal(await mark.textContent(), value);
  }
  try {
    await fixture([], ({ id, method, params, peer }) => {
      socket = peer;
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.174.0" });
      else if (method === "thread/list")
        reply({
          data:
            params.archived || params.sourceKinds?.length
              ? []
              : params.sectionId
                ? [threads[0]]
                : threads,
          nextCursor: null,
        });
      else if (method === "thread/search") {
        const cursor = params.cursor ?? null;
        savedCursors.push(cursor);
        const data = cursor
          ? [
              {
                thread: { ...threads[4], name: "Saved second page" },
                snippet: "From an older reply",
              },
            ]
          : [
              {
                thread: { ...threads[0], modelProvider: "Former" },
                snippet: "First saved hit",
              },
            ];
        reply({ data, nextCursor: cursor ? null : "older" });
      } else return false;
      return true;
    })(page);
    await page.goto(`${origin}/#token=test`);
    await row(0).waitFor();
    assert(
      await row(0)
        .locator("xpath=ancestor::li[1]")
        .evaluate((li) => li.hasAttribute("data-pinned")),
    );
    const visible = page.locator(".session-row:visible");
    await query.fill(model.toLowerCase());
    const count = page.getByRole("status", { name: "Matches in this list" });
    await count.getByText(phone ? "2 found" : "2 matches", { exact: true }).waitFor();
    await detail(row(0), "Model", model);
    await detail(row(1), "Model", model);
    assert.equal(await visible.count(), 2);
    await use(page.locator('#filters [data-filter="working"]'));
    await row(0).waitFor({ state: "hidden" });
    assert.equal(await visible.count(), 1);
    await use(page.locator('#filters [data-filter="all"]'));
    await query.fill(provider.toUpperCase());
    await detail(row(2), "Provider", provider);
    await detail(row(0), "Provider", provider);
    assert.equal(await visible.count(), 2);
    update(3, "Quartz", provider);
    await detail(row(3), "Provider", provider);
    update(3, "OrbitX777D", "Harborr2");
    await row(3).waitFor({ state: "hidden" });
    assert.equal(await visible.count(), 2);
    assert.deepEqual(savedCursors, []);
    if (process.env.MODEL_SEARCH_SCREENSHOTS)
      await page.screenshot({
        path: `${process.env.MODEL_SEARCH_SCREENSHOTS}/${width}-catalog.png`,
      });

    if (phone) await use(page.locator("#switch-session"));
    else await page.keyboard.press("Control+k");
    await search.fill(model.toLowerCase());
    await detail(hit(1), "Model", model);
    await search.fill(provider.toUpperCase());
    await detail(hit(2), "Provider", provider);
    await use(finder.getByRole("button", { name: "More matches" }));
    const saved = hits.filter({ hasText: "Saved second page" });
    await saved.waitFor();
    await detail(hit(0), "Provider", provider);
    await search.focus();
    for (let i = 0; i < (await hits.count()); i++)
      await search.press("ArrowDown");
    assert.equal(await saved.getAttribute("aria-selected"), "true");
    const previousCursors = [...savedCursors];
    assert.deepEqual(previousCursors.slice(-2), [null, "older"]);
    update(2, model, "Mountain");
    update(1, "Quartz", provider);
    await detail(hit(1), "Provider", provider);
    await hit(2).waitFor({ state: "hidden" });
    assert.equal(await saved.getAttribute("aria-selected"), "true");
    assert.deepEqual(savedCursors, previousCursors);
    if (process.env.MODEL_SEARCH_SCREENSHOTS)
      await page.screenshot({
        path: `${process.env.MODEL_SEARCH_SCREENSHOTS}/${width}-finder.png`,
      });
    await search.press("Escape");
    await detail(row(1), "Provider", provider);
    await row(2).waitFor({ state: "hidden" });
    await query.fill(model.toLowerCase());
    await detail(row(2), "Model", model);
    await row(1).waitFor({ state: "hidden" });
    assert.equal(await visible.count(), 2);
  } finally {
    await page.close();
  }
}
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
