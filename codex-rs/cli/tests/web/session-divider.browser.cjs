// Run with Playwright installed. All committed widths belong to the mock host or an isolated test service.
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { mockPreferences } = require("./preferences.browser.cjs");
const splitter = (page) =>
  page.getByRole("separator", { name: "Session list width", exact: true });
const width = (page) =>
  page
    .locator("#catalog")
    .evaluate((node) => node.getBoundingClientRect().width);
async function expectWidth(page, pixels) {
  await page.waitForFunction(
    (px) =>
      Math.abs(
        document.getElementById("catalog").getBoundingClientRect().width - px,
      ) <= 1,
    pixels,
  );
}
async function controls(page) {
  const box = await splitter(page).boundingBox();
  assert(box);
  return { x: box.x + box.width / 2, y: box.y + Math.min(box.height / 2, 250) };
}
async function drag(page, pixels) {
  const { x, y } = await controls(page);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + pixels, y, { steps: 8 });
}
async function expectQueryFits(query) {
  const textFits = await query.evaluate((input) => {
    const style = getComputedStyle(input);
    const context = document.createElement("canvas").getContext("2d");
    context.font = style.font;
    const room = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return context.measureText(input.value).width <= room;
  });
  assert(textFits, "The narrow list should show the typed query beside the clear button");
}
async function verifyResizedSearch(browser) {
  const id = "00000000-0000-4000-8000-000000000001";
  const page = await browser.newPage({ viewport: { width: 1360, height: 820 } });
  const prefs = mockPreferences();
  prefs.replaceOnDisk({
    ...prefs.current,
    sessionListWidth: 520,
    desktopFontSizes: { other: 24 },
  });
  try {
    let connect;
    await fixture([id], (request) => {
      if (request.method !== "initialize") return prefs.handle(request);
      connect = () => request.peer.send(JSON.stringify({ id: request.id, result: {} }));
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${id}#token=test`);
    const composer = page.locator("#message");
    const divider = splitter(page);
    await divider.and(page.locator('[aria-disabled="true"]')).waitFor();
    await composer.fill("Draft before connection");
    connect();
    await expectWidth(page, 520);
    await divider.and(page.locator('[aria-valuenow="520"][aria-disabled="false"]')).waitFor();
    assert.equal(await composer.inputValue(), "Draft before connection");
    const query = page.locator("#query");
    const options = page.getByRole("button", { name: "More search options" });
    const titles = page.locator("#catalog-lookup");
    const all = page.locator("#search-all-sessions");
    await query.fill("Fixture");
    await titles.waitFor();
    assert(await options.isHidden());
    await drag(page, -280);
    await page.mouse.up();
    await expectWidth(page, 240);
    await page.locator("#catalog-match-count").getByText("1 found", { exact: true }).waitFor();
    assert(await titles.isHidden() && await all.isHidden());
    const toggle = await options.boundingBox();
    const count = await page.locator("#catalog-match-count").boundingBox();
    assert(toggle.height >= 34 && toggle.width >= 34);
    assert(count.y < toggle.y + toggle.height && count.y + count.height > toggle.y);
    const catalog = await page.locator("#catalog").boundingBox();
    assert(toggle.x + toggle.width <= catalog.x + catalog.width - 4);
    assert(count.x - catalog.x <= 7, "The label should use the narrow pane's side inset");
    await page.mouse.click(toggle.x + toggle.width - 1, toggle.y + toggle.height / 2);
    assert(await all.isVisible(), "The right edge of Search should open the search actions");
    await page.mouse.click(toggle.x + 1, toggle.y + toggle.height / 2);
    assert(await all.isHidden(), "The left edge of Search should close the search actions");
    await options.press("Space");
    await page.keyboard.press("Tab");
    await titles.and(page.locator(":focus")).waitFor();
    assert(await all.isVisible());
    await options.press("Space");
    await query.fill("No matches here");
    await page.locator("#catalog-match-count").getByText("0 matches", { exact: true }).waitFor();
    assert(await options.isHidden() && await titles.isVisible() && await all.isVisible());
    await query.fill("Fixture");
    await splitter(page).press("End");
    await options.waitFor({ state: "hidden" });
    assert(await titles.isVisible() && await all.isVisible());
  } finally {
    await page.close();
  }
}
async function verifyFoldable(browser) {
  const id = "00000000-0000-4000-8000-000000000001";
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true,
  });
  const prefs = mockPreferences();
  let resumes = 0;
  const reply = "The daily audit reconciled every shipment in this warehouse. ".repeat(135);
  try {
    await fixture([id], (q) => {
      if (prefs.handle(q)) return true;
      if (q.method !== "thread/resume") return false;
      resumes++;
      const item = { type: "agentMessage", id: "long", text: reply };
      const turn = { id: "turn", status: "completed", items: [item] };
      q.peer.send(JSON.stringify({ id: q.id, result: {
        thread: { id, name: "Review inventory", cwd: "/workspace", historyMode: "paginated", canAcceptDirectInput: true, status: { type: "idle" } },
        initialTurnsPage: { data: [turn], nextCursor: null },
      } }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const group = page.locator("#duo-layout");
    const reader = page.locator("#conversation");
    const catalog = page.locator("#catalog");
    await page.locator(`.session-row[data-thread-id="${id}"]`).tap();
    await reader.waitFor();
    assert(await catalog.isHidden());
    const message = page.locator("#message");
    await message.fill("Unsent count check");
    await page.waitForFunction(() => {
      const history = document.getElementById("history");
      const bottom = history.scrollHeight - history.clientHeight;
      return bottom > history.clientHeight && Math.abs(history.scrollTop - bottom) <= 1;
    });
    await page.locator("#history").press("PageUp");
    await page.locator("#jump").waitFor();
    // Wait for the browser’s PageUp animation to finish before sampling a reading position.
    await page.locator("#history").evaluate((pane) => new Promise((done) => {
      let top = -1, stable = 0;
      function sample() {
        stable = top === pane.scrollTop ? stable + 1 : 0;
        top = pane.scrollTop;
        if (stable >= 5) done();
        else requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    }));
    const glyph = await page.evaluateHandle(() => {
      const history = document.getElementById("history").getBoundingClientRect();
      const text = document.querySelector('[data-item-id="long"] .rich p').firstChild;
      let best, distance = Infinity;
      for (let n = 0; n < text.length; n += 12) {
        const range = new Range();
        range.setStart(text, n);
        range.setEnd(text, n + 1);
        const rect = range.getBoundingClientRect();
        const d = Math.abs(rect.top - (history.top + history.height / 2));
        if (rect.top >= history.top && rect.bottom <= history.bottom && d < distance) {
          best = range;
          distance = d;
        }
      }
      return best;
    });
    await page.locator("#preferences").tap();
    const enabled = page.getByRole("checkbox", { name: "Foldable layout on this device", exact: true });
    assert.equal(await enabled.count(), 1, "An ordinary touch browser can opt into the foldable layout");
    await enabled.check();
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 880, height: 660 });
    const mode = (name) => group.locator(`[data-mode="${name}"]`);
    await page.waitForFunction(() => document.getElementById("workspace").dataset.duoMode === "sessions-chat");
    assert(await page.getByRole("button", { name: /^(Maximize conversation|Restore conversation layout)$/ }).isHidden());
    await page.waitForFunction((range) => {
      const glyph = range.getBoundingClientRect();
      const pane = document.getElementById("history").getBoundingClientRect();
      return glyph.top >= pane.top && glyph.bottom <= pane.bottom && !document.getElementById("jump").hidden;
    }, glyph);
    assert(await catalog.isVisible());
    await page.setViewportSize({ width: 728, height: 616 });
    const query = page.getByRole("searchbox", { name: "Search loaded sessions" });
    await query.fill("delivery");
    await expectQueryFits(query);
    await page.getByRole("button", { name: "Clear search", exact: true }).tap();
    assert.equal(await query.inputValue(), "");
    await mode("chat-diff").tap();
    await page.locator("#duo-diff:not([hidden])").waitFor();
    await page.setViewportSize({ width: 660, height: 880 });
    await page.waitForFunction(() => document.getElementById("workspace").dataset.duoMode === "chat-only");
    assert(await catalog.isHidden());
    await message.tap();
    await page.setViewportSize({ width: 660, height: 480 });
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await page.locator("#workspace").getAttribute("data-duo-mode"), "chat-only");
    assert(await catalog.isHidden());
    await page.setViewportSize({ width: 880, height: 660 });
    await page.locator("#duo-diff:not([hidden])").waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await group.waitFor({ state: "hidden" });
    assert.equal(await message.inputValue(), "Unsent count check");
    assert.equal(resumes, 1);
    assert.deepEqual(prefs.updates, []);
    await page.locator("#back").tap();
    await reader.waitFor({ state: "hidden" });
    assert(await catalog.isVisible());
  } finally {
    await page.close();
  }
}

async function verifyTablet(browser) {
  const p = await browser.newPage({
    viewport: { width: 1024, height: 800 },
    hasTouch: true,
    isMobile: true,
  });
  try {
    const id = "00000000-0000-4000-8000-000000000001";
    const prefs = mockPreferences();
    prefs.replaceOnDisk({
      ...prefs.current,
      sessionListWidth: 240,
      desktopFontSizes: { other: 24 },
    });
    await fixture([id], prefs.handle)(p);
    await p.goto(`${origin}/?thread=${id}#token=test`);
    await splitter(p).waitFor();
    await expectWidth(p, 240);
    const refresh = p.getByRole("button", { name: "Refresh sessions" });
    const more = p.locator(`#session-entry-${id} .row-more`);
    const tap = async (control, fromRight) => {
      const box = await control.boundingBox();
      await p.touchscreen.tap(
        box.x + (fromRight ? box.width - fromRight : box.width / 2),
        box.y + box.height / 2,
      );
    };
    await refresh.evaluate((button) =>
      button.addEventListener("click", (event) => {
        window.refreshTapped = event.isTrusted;
      }),
    );
    await tap(refresh);
    assert(
      await p.evaluate(() => window.refreshTapped),
      "The center of Refresh sessions must deliver a tap to its button",
    );
    await tap(more, 2);
    assert(await p.getByRole("menuitem", { name: "Rename" }).isVisible());
    await p.keyboard.press("Escape");
    const query = p.getByRole("searchbox", { name: "Search loaded sessions" });
    for (const pane of [240, 390]) {
      for (const text of ["", "Fixture"]) {
        await query.fill(text);
        const header = await p
          .locator(".catalog-heading")
          .evaluate((heading) => {
            const title = heading.querySelector("h1");
            const pane = heading.closest("#catalog");
            const actions = [...heading.querySelectorAll("button")].filter(
              (b) => b.getClientRects().length,
            );
            const reachable = actions.every((b) => {
              const box = b.getBoundingClientRect(),
                y = box.y + box.height / 2;
              return (
                box.width >= 44 &&
                box.height >= 44 &&
                [box.left + 2, box.right - 2].every((x) =>
                  b.contains(document.elementFromPoint(x, y)),
                )
              );
            });
            return {
              reachable,
              fits:
                title.clientWidth > 0 &&
                title.scrollWidth <= title.clientWidth &&
                pane.scrollWidth === pane.clientWidth,
              height: heading.getBoundingClientRect().height,
            };
          });
        assert(header.reachable && header.fits, JSON.stringify(header));
        if (pane === 390) assert(header.height <= 45);
      }
      if (pane === 240) {
        await drag(p, 150);
        await p.mouse.up();
        await expectWidth(p, 390);
        assert.deepEqual(prefs.updates.at(-1), { sessionListWidth: 390 });
      }
    }
  } finally {
    await p.close();
  }
}
async function verifyShared(
  browser,
  { url, threadId, setup, getWrites, restart, setWriteFailure },
) {
  const wide = { width: 1500, height: 850 },
    compact = { width: 800, height: 850 };
  const a = await browser.newContext({ viewport: wide }),
    b = await browser.newContext({ viewport: wide });
  const errors = [];
  async function open(ctx, launch) {
    const p = await ctx.newPage();
    if (setup) await setup(p);
    p.on("pageerror", (e) => errors.push(e.message));
    await p.goto(launch);
    await p.locator(`.session-row[data-thread-id="${threadId}"]`).waitFor();
    assert(!(await splitter(p).isVisible()));
    const conversation = p.locator("#conversation");
    assert.equal(await conversation.evaluate(node => node.style.getPropertyValue("--history-gutter")), "");
    await p.locator("#history").evaluate(history => {
      const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth").get;
      window.historyWidthReads = 0;
      Object.defineProperty(history, "offsetWidth", { configurable: true, get() {
        window.historyWidthReads++;
        return width.call(this);
      } });
    });
    await p.locator(`.session-row[data-thread-id="${threadId}"]`).click();
    await splitter(p).waitFor();
    await p.waitForFunction(() => {
      const history = document.getElementById("history");
      const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth").get.call(history);
      return document.getElementById("conversation").style.getPropertyValue("--history-gutter") ===
        `${width - history.clientWidth}px`;
    });
    assert.equal(await p.evaluate(() => window.historyWidthReads), 0);
    return p;
  }
  try {
    const left = await open(a, url),
      right = await open(b, url),
      handle = splitter(left);
    const initial = await width(left);
    assert(Math.abs(initial - 390) <= 1);
    assert.equal(await handle.getAttribute("aria-orientation"), "vertical");
    const start = await getWrites();
    await drag(left, 120);
    await expectWidth(left, initial + 120);
    assert.deepEqual(await getWrites(), start);
    assert.equal(await width(right), initial);
    await left.keyboard.press("Escape");
    await left.mouse.up();
    await expectWidth(left, initial);
    assert.deepEqual(await getWrites(), start);
    if (setWriteFailure) {
      setWriteFailure(true);
      await drag(left, 40);
      await left.mouse.up();
      await left
        .locator("#notice")
        .getByText(/host preference storage unavailable/i)
        .waitFor();
      await expectWidth(left, initial);
      assert.deepEqual(await getWrites(), start);
      setWriteFailure(false);
    }
    await drag(left, 180);
    const saved = Math.round(await width(left));
    assert(Math.abs(saved - initial - 180) <= 1);
    assert.deepEqual(await getWrites(), start);
    await left.mouse.up();
    await expectWidth(right, saved);
    let writes = await getWrites();
    assert.equal(writes.length, start.length + 1);
    assert.deepEqual(writes.at(-1), { sessionListWidth: saved });
    await right.setViewportSize(compact);
    await right.waitForFunction(
      () =>
        document.getElementById("catalog").getBoundingClientRect().width <= 401,
    );
    const clamped = await width(right);
    const convo = await right.locator("#conversation").boundingBox();
    assert(clamped > 239 && clamped <= 401 && convo.width >= 399);
    await right.waitForFunction(
      (px) =>
        Number(
          document
            .getElementById("session-divider")
            .getAttribute("aria-valuenow"),
        ) === px,
      Math.round(clamped),
    );
    await right.setViewportSize(wide);
    await expectWidth(right, saved);
    assert.deepEqual(await getWrites(), writes);
    await handle.focus();
    await left.keyboard.press("Home");
    await expectWidth(right, 240);
    const search = right.getByRole("searchbox", { name: "Search loaded sessions" });
    await search.fill("delivery");
    await expectQueryFits(search);
    await right.getByRole("button", { name: "Clear search", exact: true }).click();
    assert(await search.evaluate((input) => input === document.activeElement));
    assert.equal(Number(await handle.getAttribute("aria-valuemin")), 240);
    await left.keyboard.press("ArrowRight");
    await left.waitForFunction(
      () =>
        document.getElementById("catalog").getBoundingClientRect().width > 240,
    );
    const firstStep = await width(left);
    assert.equal(firstStep - 240, 16);
    await expectWidth(right, firstStep);
    await left.keyboard.press("ArrowLeft");
    await expectWidth(right, 240);
    await left.keyboard.press("End");
    await left.waitForFunction(
      () =>
        document.getElementById("catalog").getBoundingClientRect().width > 500,
    );
    const max = Number(await handle.getAttribute("aria-valuemax"));
    await expectWidth(left, max);
    await expectWidth(right, max);
    await left.keyboard.press("Enter");
    await expectWidth(right, initial);
    assert.deepEqual((await getWrites()).at(-1), { sessionListWidth: null });
    await drag(left, -70);
    await left.mouse.up();
    await expectWidth(right, initial - 70);
    await handle.dblclick();
    await expectWidth(right, initial);
    assert.deepEqual((await getWrites()).at(-1), { sessionListWidth: null });
    // A persisted user choice must apply inside a new tab, even after restarting the host.
    await drag(left, 88);
    await left.mouse.up();
    await expectWidth(right, initial + 88);
    const lastSaved = Math.round(await width(left));
    const launch = restart ? await restart(lastSaved) : url;
    const fresh = await browser.newContext({ viewport: wide });
    try {
      const newPage = await open(fresh, launch);
      await expectWidth(newPage, lastSaved);
      await newPage.reload();
      await expectWidth(newPage, lastSaved);
      const popup = new URL(launch);
      popup.searchParams.set("view", "session");
      popup.searchParams.set("thread", threadId);
      await newPage.goto(popup.href);
      await newPage.locator("#conversation:not([hidden])").waitFor();
      assert(!(await splitter(newPage).isVisible()));
    } finally {
      await fresh.close();
    }
    const touch = await browser.newContext({
      viewport: { width: 320, height: 710 },
      isMobile: true,
      hasTouch: true,
    });
    try {
      const p = await touch.newPage();
      if (setup) await setup(p);
      await p.goto(launch);
      await p.locator(`.session-row[data-thread-id="${threadId}"]`).tap();
      await p.locator("#conversation:not([hidden])").waitFor();
      assert(!(await splitter(p).isVisible()));
    } finally {
      await touch.close();
    }
    assert.deepEqual(errors, []);
    return {
      desktopWidth: wide.width,
      defaultPx: initial,
      savedPx: lastSaved,
      clampedPx: clamped,
      keyboardMinPx: 240,
      keyboardMaxPx: max,
      keyboardStepPx: firstStep - 240,
      dragOnlyWrites: 0,
      canceledWrites: 0,
      liveCrossProfile: true,
      reloadRestoresChoice: true,
      popoutAndTouchHidden: true,
      pageErrors: errors.length,
    };
  } finally {
    await a.close();
    await b.close();
  }
}
if (require.main === module)
  (async () => {
    const browser = process.argv.includes("--webkit")
      ? await webkit.launch()
      : await chromium.launch({
          executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
        });
    try {
      await verifyResizedSearch(browser);
      await verifyTablet(browser);
      await verifyFoldable(browser);
      const prefs = mockPreferences(),
        threadId = "00000000-0000-4000-8000-000000000001";
      prefs.replaceOnDisk({ ...prefs.current, desktopFontSizes: { other: 24 } });
      await verifyShared(browser, {
        url: origin + "/#token=test",
        threadId,
        setup: fixture([threadId], prefs.handle),
        getWrites: () => [...prefs.updates],
        setWriteFailure: (failing) => {
          prefs.failUpdate = failing;
        },
      });
    } finally {
      await browser.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { verifyShared };
