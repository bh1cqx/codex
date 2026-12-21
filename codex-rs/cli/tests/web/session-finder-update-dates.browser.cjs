const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const start = Date.UTC(2024, 1, 29) / 1000;
const end = Date.UTC(2024, 2, 1) / 1000;
const directory = "/studio/harbor";
const phrase = "pearl census";
const sessions = [
  ["Field notebook", start, false, directory],
  ["Second notebook", start, false, directory],
  ["Neighbor notebook", end - 1, false, directory + "/maps"],
  ["Excluded pearl census", end, false, directory],
  ["Early notebook", start - 1, false, directory],
  ["Archive first", start, true, directory],
  ["Archive second", end - 1, true, directory],
  ["Archive after midnight", end, true, directory],
  ["Archive before midnight", start - 1, true, directory],
].map(([name, updatedAt, archived, cwd], i) => ({
  id: "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"),
  name, updatedAt, archived, cwd, createdAt: [start - 1, start, end, end - 1, end + 1, start - 1, end, start, end - 1][i],
  recencyAt: end + 500 + i,
  source: "cli", status: { type: "notLoaded" }, historyMode: "paginated",
}));
const [first, second, neighbor, after, before, oldFirst, oldLast, oldAfter, oldBefore] = sessions;

async function verify(browser, phone, acceptsBounds) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1280, height: 820 }, hasTouch: phone, isMobile: phone,
    locale: "en-US", timezoneId: "America/Los_Angeles",
  });
  const requests = [];
  try {
    await fixture([], ({ peer, method, id, params }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.180.0" });
      else if (method === "thread/search" || method === "thread/list") {
        requests.push({ method, ...params });
        let rows = params.archived ? [oldBefore, oldAfter, oldFirst, oldLast] : [before, after, first, second, neighbor];
        const creation = params.createdSince !== undefined || params.createdBefore !== undefined;
        const bounded = creation || params.updatedSince !== undefined || params.updatedBefore !== undefined;
        if (creation && !acceptsBounds && method === "thread/list") {
          peer.send(JSON.stringify({ id, error: { code: -32602, message: "unknown field `createdSince`" } }));
          return true;
        }
        if (method === "thread/list" && (params.sectionId || params.sourceKinds?.length && !params.sourceKinds.includes("cli") && !params.sourceKinds.includes("interactive")))
          rows = [];
        if (params.cwd) rows = rows.filter(s => s.cwd === params.cwd);
        if (params.includedThreadIds) rows = rows.filter(s => params.includedThreadIds.includes(s.id));
        if (acceptsBounds && bounded) rows = rows.filter(row =>
          (params.updatedSince === undefined || row.updatedAt >= params.updatedSince) &&
          (params.updatedBefore === undefined || row.updatedAt < params.updatedBefore) &&
          (params.createdSince === undefined || row.createdAt >= params.createdSince) &&
          (params.createdBefore === undefined || row.createdAt < params.createdBefore));
        const offset = Number(params.cursor ?? 0), size = bounded || method === "thread/search" ? 2 : params.limit;
        const next = offset + size;
        const data = rows.slice(offset, next).map(thread => method === "thread/list" ? thread : {
          thread, snippet: "The pearl census appears in this saved message.",
        });
        reply({ data, nextCursor: next < rows.length ? String(next) : null,
          ...(params.cwd ? { cwdFilterApplied: true } : {}) });
      } else return false;
      return true;
    })(page);
    const click = b => phone ? b.tap() : b.click();
    const button = (name, root = page) => root.getByRole("button", { name, exact: true });
    const box = page.locator("#navigator[open]");
    const input = box.locator("#navigator-search");
    const more = box.locator("#navigator-more");
    const since = box.getByLabel("Updated since (UTC)", { exact: true });
    const until = box.getByLabel("Updated before (UTC)", { exact: true });
    const result = item => box.locator(".navigator-option").filter({ hasText: item.name });
    const names = () => box.locator(".navigator-option strong").allTextContents();
    const dates = async () => {
      if (!await since.isVisible()) await click(button("Filter sessions by date", box));
      await since.fill("2024-02-29");
      await until.fill("2024-03-01");
    };
    async function checkRows(expected) {
      const wanted = expected.map(s => s.name);
      for (let i = 0; i < 5; i++) {
        await expect.poll(async () => (await names()).length >= wanted.length ||
          await more.isVisible() && await more.isEnabled()).toBe(true);
        if ((await names()).length >= wanted.length) break;
        await click(more);
      }
      await expect.poll(async () => (await names()).sort()).toEqual(wanted.slice().sort());
    }
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await click(page.locator("#switch-session"));
    await expect(result(after)).toBeVisible();
    await dates();
    await checkRows([first, second, neighbor]);
    await expect(result(after)).toHaveCount(0);
    const field = box.getByRole("combobox", { name: "Date field" });
    await field.selectOption("created");
    const createdSince = box.getByLabel("Created since (UTC)", { exact: true });
    const createdBefore = box.getByLabel("Created before (UTC)", { exact: true });
    await expect(createdSince).toHaveValue("2024-02-29");
    await expect(createdBefore).toHaveValue("2024-03-01");
    await checkRows([second, after]);
    await input.fill(phrase);
    await checkRows([second, after]);
    assert(requests.some(p => p.method === "thread/search" && !p.archived && p.createdSince === start &&
      p.createdBefore === end && p.updatedSince === undefined && p.updatedBefore === undefined));
    await click(box.locator("#navigator-archive"));
    await input.fill("");
    await checkRows([oldAfter, oldBefore]);
    await input.fill(phrase);
    await click(button("Search saved messages", box));
    await checkRows([oldAfter, oldBefore]);
    assert(requests.some(p => p.archived && p.method === "thread/search" && p.createdSince === start && p.createdBefore === end));
    await createdBefore.fill("2024-02-29");
    await expect.poll(names).toEqual([]);
    await createdBefore.fill("2024-02-28");
    await expect(createdBefore).toHaveAttribute("aria-invalid", "true");
    assert(!requests.some(p => p.createdSince === start && p.createdBefore <= start));
    await createdBefore.fill("2024-03-01");
    await click(box.locator("#navigator-archive"));
    await field.selectOption("updated");
    await input.fill(phrase);
    await checkRows([first, second, neighbor]);
    assert(requests.some(p => p.method === "thread/search" && !p.archived && p.updatedSince === start && p.updatedBefore === end));
    await click(box.locator("#navigator-archive"));
    await expect(since).toHaveValue("2024-02-29");
    await input.fill("");
    await checkRows([oldFirst, oldLast]);
    await input.fill(phrase);
    await click(button("Search saved messages", box));
    await checkRows([oldFirst, oldLast]);
    assert(requests.some(p => p.method === "thread/search" && p.archived && p.updatedSince === start && p.updatedBefore === end));
    await until.fill("2024-02-29");
    await expect.poll(names).toEqual([]);
    await until.fill("2024-02-28");
    await expect(until).toHaveAttribute("aria-invalid", "true");
    await expect.poll(names).toEqual([]);
    assert(!requests.some(p => p.updatedSince === start && p.updatedBefore === start - 86400));
    await click(button("Clear dates", box));
    await expect(since).toHaveValue("");
    await expect(until).toHaveValue("");
    await checkRows([oldBefore, oldAfter, oldFirst, oldLast]);
    await click(box.locator("#close-navigator"));
    await click(button("Filter by working directory"));
    await click(button(directory));
    await page.locator("#query").fill(phrase);
    await click(button("Search messages in this directory"));
    await dates();
    await checkRows([first, second]);
    await expect(result(neighbor)).toHaveCount(0);
    assert(requests.some(p => p.method === "thread/search" && p.cwd === directory &&
      p.updatedSince === start && p.updatedBefore === end));
  } finally { await page.close(); }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const phone of [false, true]) {
      for (const acceptsBounds of [true, false]) await verify(browser, phone, acceptsBounds);
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
