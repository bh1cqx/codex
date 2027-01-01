const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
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
  source: "cli",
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

function catalog(searches, resumes, appearance = {}, onNotificationSender, onSearch) {
  const savedThreads = threads.map(thread => ({ ...thread }));
  return fixture(ids, ({ peer, id, method, params }) => {
    onNotificationSender?.((method, params) => {
      if (method === "thread/name/updated") {
        const thread = savedThreads.find(({ id }) => id === params.threadId);
        assert(thread);
        thread.name = params.threadName;
      }
      peer.send(JSON.stringify({ method, params }));
    });
    if (method === "thread/resume") resumes.push(params.threadId);
    const send = (result) => {
      peer.send(JSON.stringify({ id, result }));
      return true;
    };
    if (method === "web/preferences/get")
      return send({
        colorScheme: "system",
        palette: "github",
        ...appearance,
        sessionColors: Object.fromEntries(
          ids.slice(0, 3).map((id) => [id, "blue"]),
        ),
      });
    if (method === "thread/list") {
      const rows =
        params.sectionId || params.archived || params.sourceKinds?.length
          ? []
          : savedThreads.filter(
              (t) =>
                (!params.cwd || params.cwd === t.cwd) &&
                (!params.includedThreadIds ||
                  params.includedThreadIds.includes(t.id)),
            );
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
        thread: savedThreads.find((row) => row.id === params.threadId),
        initialTurnsPage: { data: [], nextCursor: null },
      });
    if (method === "thread/search") {
      searches.push(params.searchTerm);
      onSearch?.(params.searchTerm);
      if (params.searchTerm === "offline") {
        peer.send(
          JSON.stringify({ id, error: { code: -32000, message: "Offline" } }),
        );
        return true;
      }
      return send({
        data: savedThreads
          .filter((row) =>
            row.name.toLowerCase().includes(params.searchTerm.toLowerCase()),
          )
          .map((thread, i) => ({
            thread,
            snippet:
              params.searchTerm === "Export" && i % 3 === 0
                ? "Export completed on the second run"
                : undefined,
          })),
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
        for (const key of [
          "ArrowDown",
          "Enter",
          "Escape",
          "PageUp",
          "PageDown",
        ]) {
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

async function verifyPickerPaging(page, searches, resumes) {
  await page.locator("#switch-session").click();
  const dialog = page.locator("#navigator[open]");
  const input = dialog.locator("#navigator-search"),
    list = dialog.getByRole("grid");
  await input.fill("Export");
  await list.waitFor();
  await input.evaluate((el) => el.setSelectionRange(1, 4));
  await verifyImeKeys(input);
  const beforeSearch = searches.length;
  assert(
    await input.evaluate((el) => {
      for (const modifier of ["shiftKey", "altKey", "ctrlKey", "metaKey"]) {
        const key = new KeyboardEvent("keydown", {
          key: "PageDown",
          [modifier]: true,
          bubbles: true,
          cancelable: true,
        });
        if (!el.dispatchEvent(key)) return false;
      }
      return true;
    }),
  );
  const measure = () =>
    list.evaluate((el) => {
      const rows = [...el.children],
        option = el.querySelector('[aria-selected="true"]');
      return {
        index: rows.findIndex((row) => row.contains(option)),
        tops: rows.map((row) => row.getBoundingClientRect().top),
        page: el.clientHeight,
        scroll: el.scrollTop,
        outer: [
          document.getElementById("catalog").scrollTop,
          el.closest("dialog").scrollTop,
        ],
      };
    });
  async function turn(key, from) {
    await input.press(key);
    const to = await measure(),
      step = key === "PageDown" ? 1 : -1;
    const end = step > 0 ? from.tops.length - 1 : 0;
    if (from.index === end) assert.equal(to.index, end);
    else {
      assert(
        step * (to.index - from.index) > 0,
        `${key} should advance the highlighted session`,
      );
      const distance = (from.tops[to.index] - from.tops[from.index]) * step;
      const adjacent = Math.abs(
        from.tops[to.index] - from.tops[to.index - step],
      );
      assert(distance <= from.page + adjacent + 1);
      if (to.index !== end) {
        const nextGap = Math.abs(from.tops[to.index + step] - from.tops[to.index]);
        assert(distance + nextGap >= from.page - 1);
      }
    }
    assert.deepEqual(to.outer, from.outer);
    return to;
  }
  const initial = await measure();
  assert.equal(initial.index, 0);
  let view = await turn("PageDown", initial);
  view = await turn("PageDown", view);
  assert(view.scroll > initial.scroll);
  view = await turn("PageUp", view);
  for (const [key, bound] of [
    ["PageUp", 0],
    ["PageDown", initial.tops.length - 1],
  ]) {
    while (view.index !== bound) view = await turn(key, view);
    view = await turn(key, view);
  }
  view = await turn("PageUp", view);
  assert.deepEqual(
    await input.evaluate((el) => [
      el.value,
      el.selectionStart,
      el.selectionEnd,
      el === document.activeElement,
    ]),
    ["Export", 1, 4, true],
  );
  const title = await list.locator('[aria-selected="true"] strong').innerText();
  const chosen = threads.find((thread) => thread.name === title);
  if (await page.evaluate(() => matchMedia("(hover: hover)").matches)) {
    const active = list.locator('.navigator-option[aria-selected="true"]');
    const other = list.locator(".navigator-option").nth(view.index + 1);
    await other.hover();
    const style = (node) =>
      node.evaluate((el) => {
        const css = getComputedStyle(el);
        return [css.backgroundColor, css.borderInlineStart, css.boxShadow];
      });
    assert.equal(await active.locator("strong").innerText(), title);
    assert.notDeepEqual(await style(active), await style(other));
  }
  assert.equal(searches.length, beforeSearch);
  const beforeOpen = resumes.length;
  await input.press("Enter");
  await page
    .locator("#conversation-title")
    .getByText(title, { exact: true })
    .waitFor();
  assert.deepEqual(resumes.slice(beforeOpen), [chosen.id]);
}

async function verifyScopedEscape(page, query, phone) {
  const row = page.locator(`#session-entry-${ids[1]}`);
  if (phone) await row.locator(".row-more").tap();
  else await row.locator(".session-row").press("Shift+F10");
  await page
    .getByRole("menuitem", { name: "Filter to this directory" })
    .click();
  await page.locator("#filter-color").click();
  await page.getByRole("menuitemradio", { name: "Blue", exact: true }).click();
  assert.equal(await query.inputValue(), "Review results");
  const count = page.locator("#catalog-match-count");
  await count.getByText("1 match", { exact: true }).waitFor();
  await query.focus();
  await verifyImeKeys(query);
  assert(
    await query.evaluate((el) => {
      const press = (init, handled = false) => {
        const event = new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
          ...init,
        });
        if (handled) event.preventDefault();
        return el.dispatchEvent(event);
      };
      return (
        ["shiftKey", "ctrlKey", "altKey", "metaKey"].every((key) =>
          press({ [key]: true }),
        ) &&
        !press({}, true) &&
        el.value === "Review results"
      );
    }),
  );
  for (const value of ["Review results", "   "]) {
    await query.fill(value);
    await query.evaluate((el) => {
      el.observedQuery = null;
      el.closest("#catalog").addEventListener(
        "input",
        (event) => {
          el.observedQuery = event.target.value;
        },
        { once: true },
      );
    });
    await query.press("Escape");
    assert.equal(
      await query.inputValue(),
      "",
      "Escape should clear the catalog search",
    );
    assert.equal(await query.evaluate((el) => el.observedQuery), "");
    assert(await query.evaluate((el) => el === document.activeElement));
  }
  const clear = page.getByRole("button", { name: "Clear search", exact: true });
  await query.fill("Review results");
  await count.getByText("1 match", { exact: true }).waitFor();
  await query.press("Tab");
  assert(
    (await clear.isVisible()) &&
      (await clear.evaluate((n) => n === document.activeElement)),
    "A nonempty session search should offer a keyboard-accessible Clear search button",
  );
  await query.evaluate((el) =>
    el.closest("#catalog").addEventListener("input", (event) => {
      if (event.target === el) (el.clearInputs ??= []).push(el.value);
    }),
  );
  if (phone) await clear.tap();
  else await page.keyboard.press("Enter");
  assert.equal(await query.inputValue(), "");
  assert(await query.evaluate((n) => document.activeElement === n));
  assert(await clear.isHidden());
  assert.deepEqual(await query.evaluate((el) => el.clearInputs), [""]);
  assert(
    await query.evaluate((el) =>
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      ),
    ),
  );
  assert(await count.isHidden());
  assert.equal(await page.locator("#grouping").inputValue(), "project");
  assert.equal(
    await page
      .locator('#filters [data-filter="idle"]')
      .getAttribute("aria-pressed"),
    "true",
  );
  assert(await page.locator("#clear-directory").isVisible());
  assert.match(
    await page.locator("#filter-color").getAttribute("aria-label"),
    /blue/i,
  );
  assert.deepEqual(
    await page
      .locator(".session-row")
      .evaluateAll((rows) => rows.map((r) => r.dataset.threadId).sort()),
    ids.slice(0, 2),
  );
  assert.equal(
    await page.evaluate(
      (id) => sessionStorage.getItem(`codex-draft:${id}`),
      ids[1],
    ),
    "Unsent review",
  );
}

async function clearButtonLayout(browser, width, font) {
  const phone = width < 600;
  const page = await browser.newPage({
    viewport: { width, height: phone ? 568 : 800 },
    isMobile: phone,
    hasTouch: phone,
  });
  try {
    await catalog([], [], {
      mobileFontSizes: { other: font },
      desktopFontSizes: { other: font },
    })(page);
    await page.goto(`${origin}/#token=test`);
    const query = page.locator("#query");
    const clear = page.getByRole("button", {
      name: "Clear search",
      exact: true,
    });
    await page.locator(".session-row").first().waitFor();
    if (!phone) {
      await page.locator(`.session-row[data-thread-id="${ids[0]}"]`).click();
      await page.locator("#message:enabled").waitFor();
    }
    assert(await clear.isHidden());
    for (const text of ["   ", "Review"]) {
      await query.fill(text);
      await page.locator("#catalog-title").click();
      assert(
        await clear.isVisible(),
        "Clear search should remain available after blur",
      );
      const box = await clear.boundingBox();
      if (phone) {
        assert(box.width >= 44 && box.height >= 44);
        assert(
          await clear.evaluate((n) => {
            const b = n.getBoundingClientRect();
            return [
              [2, 2],
              [b.width - 2, 2],
              [2, b.height - 2],
              [b.width - 2, b.height - 2],
            ].every(([x, y]) =>
              n.contains(document.elementFromPoint(b.x + x, b.y + y)),
            );
          }),
        );
        await page.touchscreen.tap(
          box.x + box.width - 2,
          box.y + box.height / 2,
        );
      } else await clear.click();
      assert.equal(await query.inputValue(), "");
      assert(await clear.isHidden());
      assert(await query.evaluate((n) => n === document.activeElement));
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth),
        width,
      );
    }
    await query.fill("unmatched");
    await page
      .getByRole("button", { name: "Clear filters and search", exact: true })
      .click();
    assert(await clear.isHidden());
    assert.equal(await query.inputValue(), "");
  } finally {
    await page.close();
  }
}

async function verifyRenamedSavedMatch(browser) {
  const page = await browser.newPage();
  try {
    let socket;
    const current = threads[0];
    await fixture([current.id], ({ peer, id, method, params }) => {
      socket = peer;
      if (method !== "thread/list") return false;
      const row = params.searchTerm ? { ...current, name: "Earlier title" } : current;
      const data = params.sectionId || params.sourceKinds.length ? [] : [row];
      peer.send(JSON.stringify({ id, result: { data, nextCursor: null, readStates: {} } }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const row = page.locator(`#session-entry-${current.id}`);
    await row.waitFor();
    await page.locator("#query").fill("Earlier title");
    await page.locator("#catalog-lookup").click();
    await row.waitFor();
    assert.equal(await page.locator("#catalog-match-count").textContent(), "1 match");
    socket.send(JSON.stringify({
      method: "thread/name/updated", params: { threadId: current.id, threadName: current.name },
    }));
    await row.waitFor({ state: "detached", timeout: 2000 });
    assert.equal(await page.locator("#catalog-match-count").textContent(), "0 matches");
  } finally {
    await page.close();
  }
}

async function verifyLiveResultActivation(browser, width) {
  const phone = width === 320;
  const page = await browser.newPage({
    viewport: { width, height: 800 }, isMobile: phone, hasTouch: phone,
  });
  try {
    const resumes = [];
    let announce;
    await catalog([], resumes, {}, (send) => { announce = send; })(page);
    await page.goto(origin + "/#token=test");
    const field = page.locator("#query");
    await field.fill("Export batch");
    const id = ids[9], row = page.locator(`.session-row[data-thread-id="${id}"]`);
    await row.locator(".row-title mark").waitFor();
    await row.focus();
    await page.evaluate(() => new Promise((done) =>
      requestAnimationFrame(() => requestAnimationFrame(done))));
    const point = await row.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      if (!el.contains(document.elementFromPoint(x, y)))
        throw new Error("The original result must be hit-testable");
      return { x, y };
    });
    // Receive the rename while the matching row is still painted.
    await page.evaluate(() => {
      const schedule = window.requestAnimationFrame, held = [];
      window.requestAnimationFrame = (cb) => held.push(cb);
      window.hasCatalogFrame = () => held.length > 0;
      window.paintCatalog = () => {
        window.requestAnimationFrame = schedule;
        held.forEach(schedule);
      };
    });
    announce("thread/name/updated", {
      threadId: id, threadName: "Completed ledger review",
    });
    await page.waitForFunction(() => window.hasCatalogFrame(), null, { polling: 10 });
    if (phone) await page.touchscreen.tap(point.x, point.y);
    else await page.keyboard.press("Enter");
    await page.evaluate(() => window.paintCatalog());
    await row.waitFor({ state: "detached" });
    assert.deepEqual(resumes, [], "Activating a removed match must not attach any session");
    assert.equal(new URL(page.url()).searchParams.get("thread"), null);
    assert.equal(await field.inputValue(), "Export batch");
    const next = page.locator(`.session-row[data-thread-id="${ids[10]}"]`);
    if (phone) await next.tap(); else await next.press("Enter");
    await page.waitForFunction((expected) => new URL(location.href).searchParams.get("thread") === expected, ids[10]);
    assert.deepEqual(resumes, [ids[10]]);
  } finally {
    await page.close();
  }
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
    let announce, onSearch;
    await catalog(searches, resumes, {}, (send) => {
      announce = send;
    }, (term) => onSearch?.(term))(page);
    await page.goto(origin + "/#token=test");
    await row(1).locator(".snippet-line.agent").waitFor();
    const preview = await row(1)
      .locator(".snippet-line.agent")
      .getAttribute("title");
    const longName = "Review ".repeat(128) + "Cedar [v2]";
    announce("thread/name/updated", { threadId: ids[0], threadName: longName });
    const label = row(0).locator(".row-title");
    await page.waitForFunction(() => document.querySelector(".row-title").title.endsWith("…"));
    const shortName = await label.innerText();
    if (!phone) {
      const other = row(4).locator(".row-title"), otherName = longName + " archive";
      announce("thread/name/updated", { threadId: ids[4], threadName: otherName });
      await expect(other).toHaveAttribute("title", shortName);
      await label.hover();
      assert.equal(await label.getAttribute("title"), longName);
      assert.equal(await other.getAttribute("title"), shortName);
      announce("thread/name/updated", { threadId: ids[0], threadName: longName + " revised" });
      await expect(label).toHaveAttribute("title", longName + " revised");
      assert.equal(await label.innerText(), shortName);
      await other.hover();
      assert.equal(await label.getAttribute("title"), shortName);
      assert.equal(await other.getAttribute("title"), otherName);
      const saved = await other.elementHandle();
      await query.fill("Orchid compactor");
      await other.waitFor({ state: "detached" });
      assert.equal(await saved.evaluate(el => el.title), shortName);
      await query.hover();
      await query.fill("");
      await expect(other).toHaveAttribute("title", shortName);
      assert(await saved.evaluate(el => el.isConnected));
      await other.hover();
      assert.equal(await other.getAttribute("title"), otherName);
      await row(4).locator(".row-project").hover();
      assert.equal(await other.getAttribute("title"), shortName);
      await saved.dispose();
      announce("thread/name/updated", { threadId: ids[4], threadName: threads[4].name });
      announce("thread/name/updated", { threadId: ids[0], threadName: longName });
    }
    await query.fill("/workspace/atlas");
    assert.equal(await label.innerText(), shortName);
    assert.equal(await label.getAttribute("title"), shortName);
    await query.fill("");
    const hiddenRow = await row(4).elementHandle();
    await query.fill("cedar [v2]");
    assert.equal(await label.locator("mark").innerText(), "Cedar [v2]");
    const excerpt = await label.innerText();
    assert(excerpt.length < 240 && excerpt.includes("Cedar [v2]"));
    await expect(label).toHaveAttribute("title", excerpt);
    const entry = page.locator(`#session-entry-${ids[0]}`);
    await expect(entry.locator(".row-more")).toHaveAttribute("aria-label", "Actions for " + excerpt);
    assert((await entry.locator(".row-pin").getAttribute("aria-label")).includes(excerpt));
    if (!phone) {
      await label.hover();
      await expect(label).toHaveAttribute("title", longName);
      await query.hover();
      await expect(label).toHaveAttribute("title", excerpt);
    }
    await entry.locator(".row-more").click();
    await expect(page.locator("#row-menu")).toHaveAttribute("aria-label", "Actions for " + longName);
    await page.keyboard.press("Escape");
    assert(!await hiddenRow.evaluate(node => node.isConnected));
    announce("thread/name/updated", { threadId: ids[0], threadName: longName + " actual … observation" });
    await query.fill("…");
    const mark = label.locator("mark");
    await expect(mark).toHaveText("…");
    await expect.poll(() => mark.evaluate(el => el.previousSibling.textContent)).toBe("…ctual ");
    assert.equal(await mark.evaluate(el => el.nextSibling.textContent), " observation");
    await query.fill("cedar [v2]");
    announce("thread/name/updated", { threadId: ids[4], threadName: "Updated while filtering" });
    announce("thread/name/updated", { threadId: ids[0], threadName: "Cedar [v2] checked" });
    await page.waitForFunction(() => document.querySelector(".row-title")?.title === "Cedar [v2] checked");
    await query.fill("");
    await row(4).getByText("Updated while filtering", { exact: true }).waitFor();
    assert(await hiddenRow.evaluate(node => node.isConnected));
    assert.equal(await row(4).getAttribute("aria-pressed"), "false");
    assert.equal(
      await row(4).locator("xpath=..").locator(".row-more").getAttribute("aria-label"),
      "Actions for Updated while filtering",
    );
    announce("thread/name/updated", { threadId: ids[4], threadName: threads[4].name });
    announce("thread/name/updated", { threadId: ids[0], threadName: threads[0].name });
    await row(0).getByText(threads[0].name, { exact: true }).waitFor();
    assert(preview.includes("Read receipt") && preview.includes("Cedar [v2]"));
    assert(!preview.includes("prompt="));
    {
      await query.fill("Cedar");
      const expected = ids.slice(0, 3);
      const shown = () => page.locator(".session-row:visible").evaluateAll(rows => rows.map(r => r.dataset.threadId));
      assert.deepEqual(await shown(), expected);
      await query.evaluate(el => {
        el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        el.value = "ちず";
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertCompositionText", isComposing: true }));
      });
      announce("thread/name/updated", { threadId: ids[0], threadName: "Cedar revised during composition" });
      await row(0).getByText("Cedar revised during composition", { exact: true }).first().waitFor();
      assert.deepEqual(await shown(), expected);
      assert.equal(await query.inputValue(), "ちず");
      await query.evaluate(el => {
        el.value = "Cedar revised";
        el.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
        el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: el.value }));
      });
      assert.deepEqual(await shown(), [ids[0]]);
      announce("thread/name/updated", { threadId: ids[0], threadName: threads[0].name });
      await query.fill("");
      await row(1).waitFor();
    }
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
    const countLayoutReads = await page.evaluateHandle(() => {
      const button = document.getElementById("catalog-search-options");
      const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth").get;
      let reads = 0;
      Object.defineProperty(button, "offsetWidth", {
        configurable: true,
        get() { reads++; return width.call(this); },
      });
      return () => { delete button.offsetWidth; return reads; };
    });
    let markedTitle, plainPreview;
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
      if (term) {
        assert.equal(await row(0).locator(".row-title mark").innerText(), term);
        markedTitle ??= await row(0).locator(".row-title mark").elementHandle();
        plainPreview ??= await row(0).locator(".snippet").evaluateHandle(node => node.firstChild);
        assert(await markedTitle.evaluate(mark => mark.isConnected));
        assert(await plainPreview.evaluate(line => line.isConnected));
      } else assert.equal(await row(0).locator("mark").count(), 0);
    }
    await markedTitle.dispose();
    await plainPreview.dispose();
    await stable.dispose();
    assert.equal(await countLayoutReads.evaluate(finish => finish()), 0);
    await countLayoutReads.dispose();
    await page.locator("#grouping").selectOption("project");
    await query.fill("cedar [v2]");
    await count.getByText(phone ? "3 found" : "3 matches", { exact: true }).waitFor();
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
    const options = page.getByRole("button", { name: "More search options" });
    if (phone) {
      await options.waitFor();
      assert.equal((await options.innerText()).trim(), "Search");
      assert(await global.isHidden());
      const previousQuery = await query.inputValue();
      await query.fill("Unexpected delivery");
      await count.getByText("0 matches", { exact: true }).waitFor();
      await global.press("Enter");
      await dialog.waitFor();
      announce("thread/name/updated", { threadId: ids[8], threadName: "Unexpected delivery" });
      await count.getByText("1 found", { exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await options.and(page.locator(":focus")).waitFor();
      await options.press("Space");
      await page.keyboard.press("Tab");
      await page.locator("#catalog-lookup").and(page.locator(":focus")).waitFor();
      await options.press("Space");
      announce("thread/name/updated", { threadId: ids[8], threadName: threads[8].name });
      await query.fill(previousQuery);
      await options.waitFor();
      await options.focus();
      await page.setViewportSize({ width: 700, height: 750 });
      const titleAction = page.getByRole("button", { name: "Search titles", exact: true });
      await titleAction.and(page.locator(":focus")).waitFor();
      await page.setViewportSize({ width, height: 750 });
      await options.and(page.locator(":focus")).waitFor();
      await page.setViewportSize({ width: 700, height: 750 });
      const intentional = searches.length;
      let timer;
      const requested = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("The explicit Finder search did not reach the daemon")), 4000);
        onSearch = (term) => { if (term === previousQuery) resolve(); };
      });
      try {
        await Promise.all([requested, global.press("Enter"), dialog.waitFor()]);
      } finally {
        clearTimeout(timer);
        onSearch = null;
      }
      assert.deepEqual(searches.slice(intentional), [previousQuery]);
      await page.setViewportSize({ width, height: 750 });
      await options.waitFor();
      await page.keyboard.press("Escape");
      await options.and(page.locator(":focus")).waitFor();
      const before = searches.length;
      await options.tap();
      assert.equal(await options.getAttribute("aria-expanded"), "true");
      assert(await page.getByRole("button", { name: "Search titles", exact: true }).isVisible());
      assert.equal(searches.length, before);
      await global.tap();
    } else {
      assert(await options.isHidden());
      await global.click();
    }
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
    assert(await options.isHidden());
    assert(await global.isVisible());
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
    await page.locator("#message:enabled").fill("Unsent review");
    await page.locator("#back").click();
    await page.waitForFunction(
      (id) => document.activeElement?.dataset.threadId === id,
      ids[1],
    );
    assert.equal(await query.inputValue(), "Review results");
    await verifyScopedEscape(page, query, phone);
    assert.deepEqual(errors, []);
    await verifyPickerPaging(page, searches, resumes);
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
      await verifyRenamedSavedMatch(browser);
      for (const width of [1360, 320]) {
        await verifyLiveResultActivation(browser, width);
        await verify(browser, width);
      }
      for (const [width, font] of [
        [320, 24],
        [390, 16],
        [390, 24],
        [1360, 24],
      ]) {
        await clearButtonLayout(browser, width, font);
      }
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
