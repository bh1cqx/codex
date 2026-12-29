const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, mobile) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 390 : 761, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  page.setDefaultTimeout(5500);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const leaf = "warehouse-invoice-export-service",
    west = `/work/root/west/shared/${leaf}`,
    east = `/work/root/east/shared/${leaf}`,
    solo = "/work/isolated/literal\\part";
  const paths = [
    west,
    west,
    solo,
    `C:\\work\\north\\common\\${leaf}`,
    `D:/work/south/common/${leaf}/`,
    `\\\\archive-host\\private\\${leaf}`,
    `/work/artifacts/<img onerror="bad()">/shared/${leaf}`,
    east,
    `/work/root/regional-warehouse-fulfillment-east-01/component/${leaf}`,
    `/work/root/regional-warehouse-fulfillment-west-02/component/${leaf}`,
    `/work/root/regional-warehouse-east-fulfillment/labels/${leaf}`,
    `/work/root/regional-warehouse-west-fulfillment/labels/${leaf}`,
    `/work/root/na//packing/${leaf}/`,
    `/work/root/eu//packing/${leaf}/`,
    `/work/相同的产品运营审计手册研发组管理部门区域东区/共同/${leaf}`,
    `/work/相同的产品运营审计手册研发组管理部门区域西区/共同/${leaf}`,
    `/work/regionalWarehouseFulfillmentEastRegion/commonArea/${leaf}`,
    `/work/regionalWarehouseFulfillmentWestRegion/commonArea/${leaf}`,
    `/work/settlementReconciliatione\u0301ast/currency/${leaf}`,
    `/work/settlementReconciliatione\u0300ast/currency/${leaf}`,
    `/work/המחסןהמרכזילדוחותתפעולבזרועמזרח/משלוח/${leaf}`,
    `/work/המחסןהמרכזילדוחותתפעולבזרועמערב/משלוח/${leaf}`,
    `/work/literal  /boxes/${leaf}`,
    `/work/literal/boxes/${leaf}`,
    ...["north", "north-blue", "south", "south-blue"].map(
      (region) => `/private/reconciliation-${region}/queue/${leaf}`,
    ),
    ...[
      "audit-current",
      "audit-current-01",
      "audit-current-02",
      "billing-current",
      "billing-current-01",
      "billing-current-02",
    ].map((role) => `/private/warehouse-regional-${role}/numbers/${leaf}`),
    ...["\r\nA", "\r_B"].map((part) => `/work/regionalWarehouse${part}/breaks/${leaf}`),
  ];
  const records = paths.map((cwd, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    cwd,
    name: `Inspect shipments ${i + 1}`,
    status: { type: "idle" },
    canAcceptDirectInput: true,
    historyMode: "paginated",
    source: "cli",
    updatedAt: 1700000000 - i,
  }));
  let count = 3,
    calls = [],
    large = true;
  const row = (i) =>
    page.locator(`.session-row[data-thread-id="${records[i].id}"]`);
  const project = (i) => row(i).locator(".row-project");
  const qualifier = (i) => row(i).locator(".directory-parts > bdi");
  const visiblyStarts = async (i, value) => {
    const n = qualifier(i);
    await n.waitFor();
    return n.evaluate((el, value) => {
      const text = el.firstChild;
      if (
        text.nodeType !== Node.TEXT_NODE ||
        !text.textContent.startsWith(value)
      )
        return false;
      const r = document.createRange();
      r.setStart(text, 0);
      r.setEnd(text, value.length);
      const textBox = r.getBoundingClientRect(),
        cell = el.closest(".row-project").getBoundingClientRect();
      return textBox.left >= cell.left - 1 && textBox.right <= cell.right + 1;
    }, value);
  };
  try {
    // Exclude the catalog's recurring refresh while measuring local label lookups.
    await page.clock.install();
    await fixture(
      records.map((x) => x.id),
      ({ id, params, peer, method }) => {
        calls.push(method);
        let result;
        if (method === "initialize") result = { userAgent: "fixture/0.174.0" };
        else if (method === "web/preferences/get")
          result = {
            palette: "github",
            colorScheme: "light",
            ...(large
              ? {
                  desktopFontSizes: { other: 24 },
                  mobileFontSizes: { other: 24 },
                }
              : {}),
          };
        else if (method === "thread/list") {
          const eligible =
            params.archived || params.sectionId || params.sourceKinds?.length
              ? []
              : records.slice(0, count);
          const start = Number(params.cursor) || 0,
            end = start + params.limit;
          result = {
            data: eligible.slice(start, end),
            nextCursor: end < eligible.length ? String(end) : null,
          };
        } else if (method === "thread/turns/list")
          result = {
            data:
              params.threadId === records[33].id
                ? []
                : [
                    {
                      id: "turn",
                      status:
                        params.threadId === records[28].id
                          ? "failed"
                          : "completed",
                    },
                  ],
            nextCursor: null,
          };
        else if (method === "thread/items/list")
          result = {
            data: [
              {
                turnId: "turn",
                item: {
                  type: "agentMessage",
                  id: "reply",
                  text: "Inventory reviewed",
                },
              },
            ],
            nextCursor: null,
          };
        else return false;
        peer.send(JSON.stringify({ id, result }));
        return true;
      },
    )(page);
    await page.addInitScript(
      (id) =>
        sessionStorage.setItem(
          `codex-draft:${id}`,
          "Review the numbers before dispatch",
        ),
      records[29].id,
    );
    await page.goto(`${origin}/#token=fixture`);
    await row(0).locator(".snippet-line.agent").waitFor();
    assert.equal(
      await qualifier(0).count(),
      0,
      "Two sessions in the identical directory need no disambiguation",
    );
    assert.equal(await project(2).getAttribute("title"), solo);
    await row(0).focus();
    count = records.length;
    await page.locator("#refresh").evaluate((n) => n.click());
    await row(7).waitFor();
    assert(await row(0).evaluate((n) => document.activeElement === n));
    await page
      .locator("#more-sessions:not([aria-disabled])")
      .evaluate((n) => n.click());
    await row(27).waitFor({ state: "attached" });
    for (const [index, value] of [
      [0, "west/"],
      [1, "west/"],
      [3, "north\\"],
      [4, "south/"],
      [5, "private\\"],
      [7, "east/"],
      [8, "east-01"],
      [9, "west-02"],
      [10, "east-"],
      [11, "west-"],
      [12, "na//"],
      [13, "eu//"],
      [14, "东区/"],
      [15, "西区/"],
      [16, "East"],
      [17, "West"],
      [18, "e\u0301ast"],
      [19, "e\u0300ast"],
      [20, "זרח"],
      [21, "ערב"],
      [22, "\\x20\\x20"],
      [23, "/boxes/"],
      [34, "\\r\\nA"],
      [35, "_B"],
    ]) {
      assert(
        await visiblyStarts(index, value),
        `${value} should remain visible at ${mobile ? "phone" : "desktop"} width`,
      );
      assert.equal(await project(index).getAttribute("title"), paths[index]);
      assert.equal(
        await project(index).locator(".sr-only").textContent(),
        paths[index],
      );
      assert.equal(
        await project(index)
          .locator(":scope > bdi")
          .getAttribute("aria-hidden"),
        "true",
      );
    }
    async function visibleQualifier(index) {
      return qualifier(index).evaluate((el) => {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let visible = "",
          text;
        while ((text = walker.nextNode())) {
          const span = text.parentElement;
          const bounds = span.getBoundingClientRect(),
            style = getComputedStyle(span);
          const ellipsis =
            span.scrollWidth > span.clientWidth + 1
              ? parseFloat(style.fontSize) * 0.65
              : 0;
          for (let i = 0; i < text.length; i++) {
            const range = document.createRange();
            range.setStart(text, i);
            range.setEnd(text, i + 1);
            const rect = range.getBoundingClientRect();
            if (
              rect.left >= bounds.left &&
              rect.right <= bounds.right - ellipsis
            )
              visible += text.textContent[i];
          }
        }
        return visible;
      });
    }
    for (const cohort of [
      [24, 25, 26, 27],
      [28, 29, 30, 31, 32, 33],
    ]) {
      const labels = await Promise.all(cohort.map(visibleQualifier));
      assert.equal(
        new Set(labels).size,
        cohort.length,
        `Visible sibling labels must be distinct: ${labels.join(", ")}`,
      );
    }
    assert(!(await project(0).textContent()).includes("east"));
    assert(!(await project(7).textContent()).includes("west"));
    assert.equal(
      await qualifier(6).textContent(),
      `<img onerror="bad()">/shared/${leaf}`,
    );
    assert.equal(await project(6).locator("img").count(), 0);
    assert.equal(
      await qualifier(2).count(),
      0,
      "A literal POSIX backslash is not a separator",
    );

    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    const prior = calls.length;
    const query = page.locator("#query");
    for (const phrase of ["Inspect shipments", "Inventory reviewed"]) {
      await query.fill("");
      await query.pressSequentially(phrase);
      for (const [index, region] of [
        [0, "west/"],
        [7, "east/"],
      ]) {
        await row(index)
          .locator("mark")
          .filter({ hasText: phrase })
          .first()
          .waitFor();
        assert(
          await visiblyStarts(index, region),
          `A ${phrase} search must still distinguish the directory`,
        );
      }
    }
    const sixWay = [28, 29, 30, 31, 32, 33];
    for (const term of ["numbers", leaf, "/private/warehouse-regional"]) {
      await query.fill("");
      await query.pressSequentially(term);
      const labels = await Promise.all(sixWay.map(visibleQualifier));
      assert.equal(
        new Set(labels).size,
        sixWay.length,
        "The path match keeps each role and version visible",
      );
      assert(await row(28).locator(".row-last-failure").isVisible());
      assert(await row(33).locator(".directory-match mark").isVisible());
      if (term === "numbers")
        assert(await row(29).locator(".snippet-line.user mark").isVisible());
      const mark = row(28).locator(".directory-match mark");
      await mark.waitFor();
      assert.equal(await mark.textContent(), term);
      assert(
        await mark.evaluate((mark) => {
          const line = mark.closest(".directory-match").getBoundingClientRect(),
            range = document.createRange();
          range.setStart(mark.firstChild, 0);
          range.setEnd(mark.firstChild, Math.min(4, mark.textContent.length));
          return [...range.getClientRects()].every(
            (part) =>
              part.left >= line.left - 1 &&
              part.right <= line.right + 1 &&
              part.top >= line.top - 1 &&
              part.bottom <= line.bottom + 1,
          );
        }),
        `The leading letters of ${term} must be visible`,
      );
    }
    await query.fill("audit");
    assert.equal(await project(28).locator("mark").textContent(), "audit");
    const auditLabels = await Promise.all([28, 29, 30].map(visibleQualifier));
    assert.equal(
      new Set(auditLabels).size,
      3,
      "Highlighting the role must preserve each version",
    );
    await query.fill("east");
    assert.equal(await project(7).locator("mark").textContent(), "east");
    assert.equal(
      await row(7).locator(".directory-match").count(),
      0,
      "A leading inline path match needs no duplicate search excerpt",
    );
    await query.fill("/work/root/east/");
    await row(7).locator(".directory-match mark").waitFor();
    assert(await visiblyStarts(7, "east/"));
    assert.equal(await project(7).getAttribute("title"), east);
    await page.locator("#query").fill("");
    await qualifier(7).waitFor();
    assert(
      !calls
        .slice(prior)
        .some((m) => m === "thread/list" || m === "web/catalog/projectNames"),
      "Directory label changes need no additional native lookup",
    );
    await page.clock.resume();
    if (!mobile) {
      large = false;
      await page.setViewportSize({ width: 1440, height: 860 });
      await page.reload();
      await row(0).waitFor();
      await page.waitForFunction((id) => {
        const p = document.querySelector(
          `.session-row[data-thread-id="${id}"] .directory-prefix`,
        );
        const s = p?.nextElementSibling;
        return (
          p &&
          s &&
          p.offsetWidth + 1 >= p.scrollWidth &&
          s.offsetWidth + 1 >= s.scrollWidth
        );
      }, records[0].id);
      assert.equal(
        (await project(0).locator(".directory-prefix").textContent()) +
          (await qualifier(0).textContent()),
        west,
      );
      await page.setViewportSize({ width: 761, height: 860 });
      assert(await visiblyStarts(0, "west/"));
    }
    const selectedText = await qualifier(0).evaluate((node) => {
      const selection = getSelection();
      selection.collapse(node, 0);
      return window.find(node.textContent) && node.contains(selection.anchorNode)
        ? selection.toString()
        : "";
    });
    assert(selectedText);
    records[2] = { ...records[2], cwd: "/private/travel" };
    await page.locator("#refresh").evaluate((button) => button.click());
    await row(2).locator('[title="/private/travel"]').waitFor();
    assert.equal(
      await page.evaluate(() => getSelection().toString()),
      selectedText,
      "Changing another session’s directory preserves the Find selection on the current path",
    );
    count = 3;
    await page.locator("#refresh").click();
    await row(7).waitFor({ state: "detached" });
    await qualifier(0).waitFor({ state: "detached" });
    assert.equal(await project(0).locator(":scope > bdi").textContent(), west);
    assert(
      !(await project(0)
        .locator(":scope > bdi")
        .evaluate((n) => n.classList.contains("sr-only"))),
    );
    records[1] = { ...records[1], cwd: east };
    await page.locator("#refresh").click();
    await qualifier(1).waitFor();
    assert((await qualifier(0).textContent()).startsWith("west/"));
    assert((await qualifier(1).textContent()).startsWith("east/"));
    assert.equal(await qualifier(2).count(), 0);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const mobile of [false, true]) await check(browser, mobile);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
