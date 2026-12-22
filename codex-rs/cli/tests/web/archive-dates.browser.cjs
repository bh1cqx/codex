const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1100, height: 750 },
    hasTouch: phone,
    isMobile: phone,
    locale: "en-US",
    timezoneId: "America/Los_Angeles",
  });
  page.setDefaultTimeout(5000);
  // 17:07 on January 12 in the browser’s timezone.
  const t = Date.UTC(2026, 0, 13, 1, 7) / 1000;
  const rows = Array.from({ length: 28 }, (_, i) => ({
    id: `00000000-0000-4000-9000-${String(i + 1).padStart(12, "0")}`,
    name: i < 2 ? "Shared notes" : `Notebook ${i}`,
    cwd: i === 0 ? "/personal/notes" : "/team/notes",
    createdAt: i < 2 ? i : t - 100 - i,
    updatedAt: i === 1 ? t + 5 : t - i,
    recencyAt: i === 0 ? t + 27 : undefined,
  }));
  const [target, sibling] = rows;
  rows.push(
    { id: "missing", name: "Missing dates" },
    {
      id: "broken",
      name: "Invalid dates",
      updatedAt: 10 ** 16,
      createdAt: "yesterday",
    },
    { id: "created", name: "Created only", createdAt: t - 1000 },
  );
  const requests = [],
    restored = [];
  const tap = (el) => (phone ? el.tap() : el.click());
  const dialog = page.locator("#navigator[open]");
  const sort = dialog.locator("#navigator-sort"),
    input = dialog.locator("#navigator-search"),
    options = dialog.getByRole("gridcell", { name: /^Restore and open / });
  const option = (thread) => options.filter({ hasText: thread.id });
  const time = (thread) => option(thread).locator("time");
  try {
    await fixture([], ({ peer, id, method, params }) => {
      let result;
      if (method === "thread/list" && params.archived) {
        assert(params.currentAccountOnly && params.useStateDbOnly);
        const key = params.sortKey,
          cursor = params.cursor ?? null;
        requests.push([key, cursor]);
        const value = (row) => {
          const seconds =
            key === "created_at"
              ? row.createdAt
              : (row.recencyAt ?? row.updatedAt);
          return Number.isFinite(new Date(seconds * 1000).getTime())
            ? seconds
            : -Infinity;
        };
        const sorted = [...rows].sort((x, y) => value(y) - value(x));
        const offset = cursor ? Number(cursor.split(":")[1]) : 0;
        const data = sorted.slice(offset, offset + params.limit);
        result = {
          data,
          nextCursor:
            offset + data.length < sorted.length
              ? `${key}:${offset + data.length}`
              : null,
        };
      } else if (method === "thread/unarchive" || method === "thread/resume") {
        if (method === "thread/unarchive") restored.push(params.threadId);
        result = {
          thread: rows.find((r) => r.id === params.threadId),
          initialTurnsPage: { data: [], nextCursor: null },
        };
      } else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    await page.goto(`${origin}/#token=test`);
    await tap(page.locator("#switch-session"));
    const archive = dialog.getByRole("button", { name: "Archived", exact: true });
    if (phone) {
      const size = await page.addStyleTag({ content: "#navigator { --other-font-size: 24px; }" });
      try {
        const title = await dialog.getByRole("heading").boundingBox();
        const close = dialog.getByRole("button", { name: "Close search" });
        const button = await close.boundingBox();
        const archived = await archive.boundingBox();
        assert(archived.width >= 44 && archived.height >= 44);
        assert(button.width >= 44 && button.height >= 44);
        assert(title.y >= button.y && title.y + title.height <= button.y + button.height &&
          button.x >= archived.x + archived.width, "Close search should stay at the end of the title row");
        await tap(close);
        await dialog.waitFor({ state: "hidden" });
        await tap(page.locator("#switch-session"));
        await tap(archive);
      } finally {
        await size.evaluate((node) => node.remove());
      }
    } else await tap(archive);
    await options.nth(24).waitFor();
    assert(
      await sort.isVisible(),
      "Archive sort should be available before typing",
    );
    assert.equal(await sort.innerText(), "Last active");
    assert.deepEqual(requests, [["recency_at", null]]);
    assert((await options.first().innerText()).includes(target.id));
    const primary = time(target);
    assert.equal(
      await primary.getAttribute("datetime"),
      new Date((t + 27) * 1000).toISOString(),
    );
    assert.equal(
      await time(sibling).getAttribute("datetime"),
      new Date((t + 5) * 1000).toISOString(),
    );
    const visible = await primary.innerText();
    assert.match(visible, /5:07:27\s*PM/i);
    assert.match(visible, /Jan(?:uary)? 12|1\/12\/2026|2026-01-12/i);
    assert.notEqual(visible, await time(sibling).innerText());
    assert.match(
      await primary.getAttribute("title"),
      /Last active.*5:07:27\s*PM/i,
    );
    const name = await option(target).getAttribute("aria-label");
    assert(
      name.includes(target.cwd) &&
        name.includes(target.id) &&
        /Last active/i.test(name) &&
        /5:07:27\s*PM/i.test(name),
    );
    if (process.env.ARCHIVE_DATES_SCREENSHOTS)
      await page.screenshot({
        path: `${process.env.ARCHIVE_DATES_SCREENSHOTS}/${phone ? 320 : 1100}-archive-dates.png`,
      });

    const more = dialog.getByRole("button", {
      name: "Load more archived sessions",
    });
    await tap(more);
    for (const row of rows.slice(-3)) {
      await option(row).waitFor();
      assert.equal(await time(row).count(), 0);
    }
    await input.press("ArrowDown");
    assert.equal(await option(sibling).getAttribute("aria-selected"), "true");
    await tap(sort);
    await options.nth(24).waitFor();
    assert.equal(await sort.innerText(), "Created");
    assert((await options.first().innerText()).includes(rows[2].id));
    assert.equal(await option(sibling).count(), 0);
    await tap(more);
    await option(sibling).waitFor();
    assert.equal(await option(sibling).getAttribute("aria-selected"), "true");
    assert.equal(
      await time(target).getAttribute("datetime"),
      new Date(0).toISOString(),
    );
    assert.equal(
      await time(rows.at(-1)).getAttribute("datetime"),
      new Date((t - 1000) * 1000).toISOString(),
    );
    for (const row of rows.slice(-3, -1))
      assert.equal(await time(row).count(), 0);
    assert.deepEqual(requests, [
      ["recency_at", null],
      ["recency_at", "recency_at:25"],
      ["created_at", null],
      ["created_at", "created_at:25"],
    ]);
    await input.fill("shared notes");
    await option(target).locator("mark").waitFor();
    assert.equal(await options.count(), 2);
    await tap(sort);
    await option(target).locator("time").waitFor();
    assert.equal(await input.inputValue(), "shared notes");
    assert((await options.first().innerText()).includes(target.id));
    assert.deepEqual(requests.slice(-2), [
      ["created_at", null],
      ["recency_at", null],
    ]);
    await tap(option(sibling));
    await page.waitForURL((u) => u.searchParams.get("thread") === sibling.id);
    assert.deepEqual(restored, [sibling.id]);
  } finally {
    await page.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const phone of [false, true]) await verify(b, phone);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
