const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const rows = Array.from({ length: 128 }, (_, i) => ({
  id: id(i + 1),
  name: `Notebook ${i + 1}`,
  cwd: i === 126 ? "/images" : "/notes",
  updatedAt: 300 - i,
  status: { type: "idle" },
  canAcceptDirectInput: true,
  historyMode: "paginated",
}));
const [imageRow, textRow] = rows.slice(-2);
const text = "Finish the vaportrail diagram";
const fileName = "private-comet.png";
const bytes =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZQAAAABJRU5ErkJggg==";

async function check(browser, touch, indexed) {
  const ctx = await browser.newContext({
    viewport: { width: touch ? 320 : 1360, height: 830 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    let catalog = [textRow, imageRow];
    let unavailable = false;
    const rpc = [];
    await fixture(
      rows.map((row) => row.id),
      ({ id: seq, peer, method, params }) => {
        rpc.push({ method, params });
        let result;
        if (method === "initialize") {
          result = { userAgent: indexed ? "codex/0.174.0" : "codex/0.170.0" };
        } else if (method === "web/preferences/get") {
          result = {
            palette: "github",
            colorScheme: "system",
            sessionColors: { [textRow.id]: "rose", [rows[0].id]: "blue" },
          };
        } else if (method === "thread/list") {
          let source =
            params.sectionId || params.sourceKinds?.length ? [] : catalog;
          if (params.includedThreadIds) {
            assert.equal(params.currentAccountOnly, true);
            assert.equal(params.useStateDbOnly, true);
            assert.notEqual(params.archived, true);
            if (unavailable) {
              peer.send(
                JSON.stringify({
                  id: seq,
                  error: { code: -32000, message: "Try again" },
                }),
              );
              return true;
            }
            source = source.filter((row) =>
              params.includedThreadIds.includes(row.id),
            );
          }
          const start = Number(params.cursor ?? 0);
          const end = start + params.limit;
          result = {
            data: source.slice(start, end),
            nextCursor: end < source.length ? String(end) : null,
          };
        } else if (method === "thread/read" || method === "thread/resume") {
          const thread = catalog.find((row) => row.id === params.threadId);
          assert(thread, "Only catalogued sessions may be opened");
          result = { thread, initialTurnsPage: { data: [], nextCursor: null } };
        } else return false;
        peer.send(JSON.stringify({ id: seq, result }));
        return true;
      },
    )(ctx);
    const page = await ctx.newPage();
    page.setDefaultTimeout(5000);
    const hit = (node) => (touch ? node.tap() : node.click());
    const row = (thread) =>
      page.locator(`.session-row[data-thread-id="${thread.id}"]`);
    const selectDrafts = () =>
      touch
        ? page.locator("#more-filters").selectOption("drafts")
        : hit(page.locator('[data-filter="drafts"]'));
    const color = async (name) => {
      await hit(
        page.getByRole("button", { name: /^Filter by session color/i }),
      );
      await hit(page.getByRole("menuitemradio", { name, exact: true }));
    };
    const expectRows = (...threads) =>
      page.waitForFunction(
        (ids) => {
          const visible = [
            ...document.querySelectorAll("#session-list .session-row"),
          ]
            .map((node) => node.dataset.threadId)
            .sort();
          return (
            visible.length === ids.length &&
            visible.every((value, i) => value === ids[i])
          );
        },
        threads.map((t) => t.id).sort(),
      );
    const filterCount = (value) =>
      page.waitForFunction(
        (v) =>
          document.querySelector('[data-filter="drafts"] .count')
            .textContent === v,
        value,
      );
    const lookups = () => rpc.filter((r) => r.params?.includedThreadIds);
    await page.goto(origin + "/#token=test");
    await hit(row(textRow));
    await page.locator("#message").fill(text);
    await hit(page.locator("#back"));
    await hit(row(imageRow));
    await page.locator("#image-files").setInputFiles({
      name: fileName,
      mimeType: "image/png",
      buffer: Buffer.from(bytes, "base64"),
    });
    await page
      .getByRole("button", { name: `Remove ${fileName}`, exact: true })
      .waitFor();
    await hit(page.locator("#back"));
    await filterCount("2");
    await page.evaluate(
      ({ missing, whitespace }) => {
        sessionStorage.setItem(
          `codex-draft:${missing}`,
          "unlisted private draft",
        );
        sessionStorage.setItem(`codex-draft:${whitespace}`, " \n");
      },
      { missing: id(150), whitespace: id(126) },
    );

    catalog = rows;
    await page.reload();
    await row(rows[0]).waitFor();
    await filterCount("0+");
    if (touch)
      assert.match(
        await page
          .locator('#more-filters option[value="drafts"]')
          .textContent(),
        /0\+/,
      );
    else assert(await page.locator('[data-filter="drafts"]').isVisible());
    assert(
      !lookups().some((r) => r.params.includedThreadIds.includes(textRow.id)),
    );
    await selectDrafts();
    if (!indexed) {
      await expectRows();
      for (let i = 0; i < 5; i++) {
        await hit(page.locator("#more-sessions"));
        await page.waitForFunction(
          () =>
            !document
              .querySelector("#more-sessions")
              .hasAttribute("aria-disabled"),
        );
      }
    }
    await expectRows(textRow, imageRow);
    await filterCount("2");
    assert(await page.locator("#more-sessions").isHidden());
    assert.equal(
      lookups().some((r) => r.params.includedThreadIds.includes(imageRow.id)),
      indexed,
    );
    assert(
      !lookups().some((r) => r.params.includedThreadIds.includes(id(126))),
    );

    const withFiles = page.getByRole("button", { name: "With attachments" });
    await hit(withFiles);
    await expectRows(imageRow);
    await filterCount("1");
    if (indexed) {
      const start = lookups().length;
      await page.reload();
      await expectRows(imageRow);
      assert.equal(await withFiles.getAttribute("aria-pressed"), "true");
      const ids = lookups()
        .slice(start)
        .flatMap((r) => r.params.includedThreadIds);
      assert(ids.includes(imageRow.id));
      assert(!ids.includes(textRow.id));
    }
    await hit(withFiles);
    await expectRows(textRow, imageRow);
    await filterCount("2");

    const beforeSearch = lookups().length;
    await page.locator("#query").fill("vaportrail");
    await expectRows(textRow);
    await row(textRow)
      .locator(".snippet mark")
      .getByText("vaportrail", { exact: true })
      .waitFor();
    assert(await page.locator("#search-all-sessions").isHidden());
    await page.locator("#query").fill("");
    await expectRows(textRow, imageRow);
    assert.equal(lookups().length, beforeSearch);
    if (!indexed) return;
    unavailable = true;
    await hit(page.locator("#refresh"));
    const retry = page.locator("#retry-catalog");
    await retry.waitFor();
    await expectRows(textRow, imageRow);
    unavailable = false;
    await hit(retry);
    await retry.waitFor({ state: "hidden" });
    await expectRows(textRow, imageRow);
    await color("Any color");
    await expectRows(textRow);
    await color("Blue");
    await expectRows();
    await color("Rose");
    await expectRows(textRow);
    await color("All sessions");
    await expectRows(textRow, imageRow);
    await hit(page.locator("#filter-directory"));
    await hit(page.getByRole("button", { name: "/images", exact: true }));
    await expectRows(imageRow);
    await page.reload();
    await expectRows(imageRow);
    await hit(page.locator("#clear-directory"));
    await expectRows(imageRow, textRow);

    const fresh = await ctx.newPage();
    await fresh.goto(origin + "/#token=test");
    await fresh.locator(".session-row").first().waitFor();
    assert.equal(
      await fresh.locator('[data-filter="drafts"] .count').textContent(),
      "0",
    );
    assert.equal(await fresh.locator(".draft-marker").count(), 0);
    await fresh.close();

    await hit(row(imageRow));
    await hit(
      page.getByRole("button", { name: `Remove ${fileName}`, exact: true }),
    );
    await hit(page.locator("#back"));
    await page.locator("#workspace.reading").waitFor({ state: "hidden" });
    await expectRows(textRow);
    assert(await row(textRow).evaluate((el) => el === document.activeElement));
    await hit(row(textRow));
    const composer = page.locator("#message");
    assert.equal(await composer.inputValue(), text);
    await composer.fill("");
    await hit(page.locator("#back"));
    await page.locator('[data-filter="all"][aria-pressed="true"]').waitFor();
    await row(rows[0]).waitFor();
    assert.equal(await row(textRow).locator(".draft-marker").count(), 0);
    const sent = JSON.stringify(rpc);
    for (const privateContent of [
      text,
      "vaportrail",
      fileName,
      bytes,
      "unlisted private draft",
    ])
      assert(!sent.includes(privateContent));
  } finally {
    await ctx.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true])
      for (const indexed of [true, false]) await check(browser, touch, indexed);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
