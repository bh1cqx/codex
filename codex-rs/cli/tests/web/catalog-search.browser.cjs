const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const lateReply =
  "The first pass is complete.\n\n" +
  `:codex-followup[**Read** receipt]{prompt="${"bury these details ".repeat(24)}"}. ` +
  "The background job is still running. ".repeat(3) +
  "Inspect the Cedar [v2] queue before retrying.";
const threads = Array.from({ length: 60 }, (_, i) => ({
  id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
  name: `Export batch ${i + 1}`,
  cwd: "/workspace/atlas",
  updatedAt: 1700000000 - i,
  status: { type: "idle" },
  historyMode: "paginated",
  canAcceptDirectInput: true,
}));
threads[0].name = "Cedar [v2] build";
threads[1].name = "Review results";
threads[2].cwd = "/workspace/Cedar [v2]";
threads[58].name = "Orchid compactor";
const ids = threads.map(({ id }) => id);

function catalog(searches, resumes) {
  return fixture(ids, ({ peer, id, method, params }) => {
    if (method === "thread/resume") resumes.push(params.threadId);
    const send = (result) => {
      peer.send(JSON.stringify({ id, result }));
      return true;
    };
    if (method === "thread/list") {
      const rows =
        params.sectionId || params.archived || params.sourceKinds?.length
          ? []
          : threads;
      const offset = Number(params.cursor || 0),
        end = offset + params.limit;
      return send({
        data: rows.slice(offset, end),
        nextCursor: end < rows.length ? String(end) : null,
      });
    }
    if (method === "thread/turns/list" && params.threadId === ids[1])
      return send({
        data: [{ id: "last", status: "completed" }],
        nextCursor: null,
      });
    if (method === "thread/items/list" && params.threadId === ids[1])
      return send({
        data: [
          {
            turnId: "last",
            item: { type: "agentMessage", id: "reply", text: lateReply },
          },
        ],
        nextCursor: null,
      });
    if (method === "thread/resume" || method === "thread/read")
      return send({
        thread: threads.find((row) => row.id === params.threadId),
        initialTurnsPage: { data: [], nextCursor: null },
      });
    if (method === "thread/search") {
      searches.push(params.searchTerm);
      if (params.searchTerm === "offline") {
        peer.send(
          JSON.stringify({ id, error: { code: -32000, message: "Offline" } }),
        );
        return true;
      }
      return send({
        data: threads
          .filter((row) =>
            row.name.toLowerCase().includes(params.searchTerm.toLowerCase()),
          )
          .map((thread) => ({ thread })),
        nextCursor: null,
      });
    }
    return false;
  });
}

async function verifyImeKeys(field) {
  await field.focus();
  assert(
    await field.evaluate((input) => {
      const active = input.getAttribute("aria-activedescendant");
      for (const [isComposing, keyCode] of [
        [true, 0],
        [false, 229],
      ])
        for (const key of ["ArrowDown", "Enter", "Escape"]) {
          const event = new KeyboardEvent("keydown", {
            key,
            isComposing,
            keyCode,
            bubbles: true,
            cancelable: true,
          });
          if (
            !input.dispatchEvent(event) ||
            document.activeElement !== input ||
            input.getAttribute("aria-activedescendant") !== active
          )
            return false;
        }
      return true;
    }),
    "IME keys should stay with the search field",
  );
}

async function verify(browser, width) {
  const phone = width === 320;
  const page = await browser.newPage({
    viewport: { width, height: 750 },
    isMobile: phone,
    hasTouch: phone,
  });
  const searches = [],
    resumes = [],
    errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const row = (index) =>
    page.locator(`.session-row[data-thread-id="${ids[index]}"]`);
  const query = page.locator("#query"),
    count = page.locator("#catalog-match-count"),
    global = page.locator("#search-all-sessions"),
    search = page.locator("#navigator-search");
  const dialog = page.locator("#navigator[open]");
  try {
    await catalog(searches, resumes)(page);
    await page.goto(origin + "/#token=test");
    await row(1).locator(".snippet-line.agent").waitFor();
    const preview = await row(1)
      .locator(".snippet-line.agent")
      .getAttribute("title");
    assert(preview.includes("Read receipt") && preview.includes("Cedar [v2]"));
    assert(!preview.includes("prompt="));
    await query.fill("bury these details");
    await row(1).waitFor({ state: "hidden" });
    await query.fill("");
    await row(1).waitFor();
    assert.equal(await page.locator(".session-row").count(), 25);
    const stable = await row(0).evaluateHandle((row) => {
      const entry = row.closest(".session-entry");
      return [
        entry,
        row,
        entry.querySelector(".row-pin"),
        entry.querySelector(".row-more"),
      ];
    });
    for (const term of [
      "Cedar",
      "Cedar [v2]",
      "Cedar [v2] build",
      "Cedar",
      "",
    ]) {
      await query.fill(term);
      const matches = term.endsWith("build")
        ? [0]
        : term
          ? [0, 1, 2]
          : threads.slice(0, 25).map((_, i) => i);
      assert.deepEqual(
        await page
          .locator(".session-row")
          .evaluateAll((rows) => rows.map((r) => r.dataset.threadId)),
        matches.map((i) => ids[i]),
      );
      assert(
        await stable.evaluate((nodes) =>
          nodes.every((node) => node.isConnected),
        ),
      );
      assert(await query.evaluate((node) => node === document.activeElement));
      if (term)
        assert.equal(await row(0).locator(".row-title mark").innerText(), term);
      else assert.equal(await row(0).locator("mark").count(), 0);
    }
    await stable.dispose();
    await page.locator("#grouping").selectOption("project");
    await query.fill("cedar [v2]");
    await count.filter({ hasText: /^3 matches$/ }).waitFor();
    for (const [index, selector] of [
      [0, ".row-title"],
      [1, ".snippet"],
      [2, ".row-project"],
    ]) {
      const mark = row(index).locator(`${selector} mark`);
      assert.equal(await mark.innerText(), "Cedar [v2]");
      const visible = await mark.evaluate((node) => {
        const field = node.closest(".snippet-line, .row-title, .row-project");
        const bounds = field.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(node);
        const text = [...range.getClientRects()];
        return (
          text.length > 0 &&
          text.every(
            (r) =>
              r.width > 0 &&
              r.left >= bounds.left - 0.5 &&
              r.right <= bounds.right + 0.5,
          )
        );
      });
      assert(visible, `Search term clipped in ${selector} at ${width}px`);
    }
    assert(
      !(await row(1).locator(".snippet-line.agent").innerText()).includes(
        "first pass",
      ),
    );
    assert.deepEqual(searches, []);
    await verifyImeKeys(query);
    assert.deepEqual(resumes, []);
    await query.press("ArrowDown");
    assert.equal(
      await page.locator(":focus").getAttribute("data-thread-id"),
      ids[0],
    );
    await query.press("ArrowUp");
    assert.equal(
      await page.locator(":focus").getAttribute("data-thread-id"),
      ids[2],
    );
    if (!phone) {
      await row(0).click({ modifiers: ["Meta"] });
      await row(2).click({ modifiers: ["Shift"] });
      assert.equal(
        await page.locator("#session-list .session-row[data-selected]").count(),
        3,
      );
      await page.locator("#clear-session-selection").click();
    }
    if (phone) await page.locator("#more-filters").selectOption("idle");
    else await page.locator("#filters [data-filter=idle]").click();
    if (phone) await global.tap();
    else await global.click();
    await dialog.waitFor();
    assert.equal(await search.inputValue(), "cedar [v2]");
    await search.fill("offline");
    await dialog
      .locator("#navigator-empty")
      .filter({ hasText: "Could not search older sessions" })
      .waitFor();
    await search.fill("unlisted");
    await dialog
      .locator("#navigator-empty")
      .filter({ hasText: "No matching sessions" })
      .waitFor();
    await search.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await query.inputValue(), "cedar [v2]");
    assert.equal(
      await page
        .locator("#filters [data-filter=idle]")
        .getAttribute("aria-pressed"),
      "true",
    );
    await query.fill("orchid");
    await count.filter({ hasText: /^0 matches$/ }).waitFor();
    await query.press("Enter");
    await dialog.waitFor();
    assert.equal(await search.inputValue(), "orchid");
    // Reopen before the browser delivers the previous dialog's close event.
    await dialog.evaluate((node) => {
      const closed = new Promise((resolve) =>
        node.addEventListener("close", () => resolve(), { once: true }),
      );
      node.close();
      document.getElementById("search-all-sessions").click();
      return closed;
    });
    await dialog
      .locator('.navigator-option[aria-selected="true"]')
      .filter({ hasText: "Orchid compactor" })
      .waitFor();
    assert(searches.includes("orchid"));
    await verifyImeKeys(search);
    assert.deepEqual(resumes, []);
    await search.press("Enter");
    await page
      .locator("#conversation-title")
      .filter({ hasText: "Orchid compactor" })
      .waitFor();
    assert.equal(new URL(page.url()).searchParams.get("thread"), ids[58]);
    assert.deepEqual(resumes, [ids[58]]);
    await page.locator("#back").click();
    await dialog.waitFor({ state: "hidden" });
    await query.fill("Export batch 10");
    await row(9).waitFor();
    // Mobile keyboards can send both events before the next animation frame.
    await query.evaluate((field) => {
      field.focus();
      field.value = "Review results";
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await page
      .locator("#conversation-title")
      .filter({ hasText: "Review results" })
      .waitFor();
    assert.equal(new URL(page.url()).searchParams.get("thread"), ids[1]);
    await page.locator("#back").click();
    await page.waitForFunction(
      (id) => document.activeElement?.dataset.threadId === id,
      ids[1],
    );
    assert.equal(await query.inputValue(), "Review results");
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

if (require.main === module)
  (async () => {
    const browser = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      for (const width of [1280, 320]) await verify(browser, width);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
