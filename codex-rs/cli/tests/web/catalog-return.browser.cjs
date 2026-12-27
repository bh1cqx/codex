const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, phone) {
  const context = await browser.newContext({
    viewport: { width: phone ? 320 : 1280, height: 640 },
    isMobile: phone,
    hasTouch: phone,
  });
  try {
    const page = await context.newPage();
    const threads = Array.from({ length: 130 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      name: `${i >= 80 ? "Older " : ""}Weekly report ${i + 1}`,
      cwd: "/projects/reports",
      source: "cli",
      status: { type: "active", activeFlags: [] },
      updatedAt: 1700000000 - i,
      historyMode: "paginated",
      canAcceptDirectInput: true,
    }));
    let socket, loadedIds = [], releasePage, pageStarted;
    const pageLimits = [];
    let delayedPreviews = false;
    const archived = new Set();
    await fixture(
      threads.map((t) => t.id),
      ({ method, params, id, peer }) => {
        socket = peer;
        let result;
        if (method === "initialize") result = { userAgent: "fixture/0.174.0" };
        else if (method === "web/catalogViews/owner")
          result = { owner: "a".repeat(64) };
        else if (method === "thread/loaded/list")
          result = { data: loadedIds, nextCursor: null };
        else if (method === "thread/list") {
          const eligible =
            params.archived || params.sectionId || params.sourceKinds?.length
              ? []
              : threads.filter(
                  (t) =>
                    !archived.has(t.id) &&
                    (!params.searchTerm ||
                      t.name
                        .toLowerCase()
                        .includes(params.searchTerm.toLowerCase())) &&
                    (!params.includedThreadIds ||
                      params.includedThreadIds.includes(t.id)),
                );
          const start = Number(params.cursor) || 0,
            end = start + params.limit;
          result = {
            data: eligible.slice(start, end),
            nextCursor: end < eligible.length ? String(end) : null,
          };
          if (
            !params.sectionId &&
            !params.sourceKinds?.length &&
            !params.includedThreadIds
          ) {
            pageLimits.push(params.limit);
            if (pageStarted && params.limit > 25) {
              releasePage = () => peer.send(JSON.stringify({ id, result }));
              pageStarted();
              pageStarted = null;
              return true;
            }
          }
        } else if (method === "thread/turns/list") {
          result = {
            data: [{ id: "sample", status: "completed", items: [] }],
            nextCursor: null,
          };
        } else if (method === "thread/items/list") {
          const data = [
            {
              turnId: "sample",
              item: {
                id: "prompt",
                type: "userMessage",
                content: [{ type: "text", text: "Read the report" }],
              },
            },
            {
              turnId: "sample",
              item: {
                id: "reply",
                type: "agentMessage",
                text: "The weekly report is ready",
              },
            },
          ];
          const reply = () =>
            peer.send(
              JSON.stringify({ id, result: { data, nextCursor: null } }),
            );
          if (delayedPreviews) setTimeout(reply, 18);
          else reply();
          return true;
        } else if (method === "thread/resume" || method === "thread/read")
          result = {
            thread: threads.find((t) => t.id === params.threadId),
            initialTurnsPage: { data: [], nextCursor: null },
          };
        else return false;
        peer.send(JSON.stringify({ id, result }));
        return true;
      },
    )(page);
    await page.addInitScript(() => {
      const schedule = window.requestAnimationFrame.bind(window);
      const frames = [];
      let paused = false;
      window.requestAnimationFrame = (callback) =>
        schedule((time) => {
          if (paused && callback.name === "render") frames.push(callback);
          else callback(time);
        });
      window.holdCatalogRender = (hold) => {
        paused = hold;
        if (!hold) frames.splice(0).forEach(schedule);
      };
      document.addEventListener(
        "click",
        (event) => {
          const row = event.target.closest?.(".session-row");
          if (!row) return;
          const catalog = document.getElementById("catalog");
          window.openedCatalogRow = {
            id: row.dataset.threadId,
            y: Math.round(
              row.getBoundingClientRect().top -
                catalog.getBoundingClientRect().top,
            ),
          };
        },
        true,
      );
    });
    await page.goto(origin + "/#token=test");
    const row = (i) =>
      page.locator(`.session-row[data-thread-id="${threads[i].id}"]`);
    const position = (target) =>
      target.evaluate((el) => {
        const catalog = document.getElementById("catalog");
        return Math.round(
          el.getBoundingClientRect().top - catalog.getBoundingClientRect().top,
        );
      });
    const center = async (target) => {
      const id = await target.getAttribute("data-thread-id");
      const settled = await page.evaluate(async (id) => {
        const catalog = document.getElementById("catalog");
        let stable = 0;
        for (let frame = 0; frame < 120 && stable < 4; frame++) {
          await new Promise(requestAnimationFrame);
          const row = document.querySelector(
            `.session-row[data-thread-id="${id}"]`,
          );
          row.focus({ preventScroll: true });
          const delta =
            row.getBoundingClientRect().top -
            catalog.getBoundingClientRect().top -
            (catalog.clientHeight - row.offsetHeight) / 2;
          const top = Math.max(
            0,
            Math.min(
              catalog.scrollTop + delta,
              catalog.scrollHeight - catalog.clientHeight,
            ),
          );
          if (Math.abs(top - catalog.scrollTop) <= 1) stable++;
          else {
            catalog.scrollTop = top;
            stable = 0;
          }
        }
        return stable === 4;
      }, id);
      assert(settled, "the chosen row settled before opening");
    };
    const openingPosition = async (i) => {
      const opened = await page.evaluate(() => window.openedCatalogRow);
      assert.equal(opened.id, threads[i].id);
      assert(
        opened.y >= 0 && opened.y < 640,
        `session ${i + 1} was activated at ${opened.y}px`,
      );
      return opened.y;
    };
    const open = async (i) => {
      const target = row(i);
      await center(target);
      const count = page.locator("#session-selection-count");
      const previous = await count.evaluateHandle((node) => node.firstChild);
      if (phone) await target.tap();
      else await target.press("Enter");
      assert(await count.evaluate((node, prior) => node.firstChild === prior, previous),
        "opening a row leaves the hidden selection count alone");
      await previous.dispose();
      await page
        .locator("#conversation-title")
        .getByText(threads[i].name, { exact: true })
        .waitFor();
      return openingPosition(i);
    };
    const watchReturn = (id, y) =>
      page.evaluate(({ id, y }) => {
        const catalog = document.getElementById("catalog");
        window.returnFrames = new Promise((resolve, reject) => {
          const positions = [];
          let frames = 0;
          const sample = () => {
            const row = document.activeElement;
            if (row?.dataset.threadId === id && catalog.clientHeight) {
              const top = Math.round(
                row.getBoundingClientRect().top -
                  catalog.getBoundingClientRect().top,
              );
              if (positions.length || Math.abs(top - y) <= 2)
                positions.push(top);
            }
            if (positions.length === 24) resolve(positions);
            else if (++frames < 240) requestAnimationFrame(sample);
            else reject(new Error("The returned session did not regain its saved position."));
          };
          requestAnimationFrame(sample);
        });
      }, { id, y });
    const returned = async (target, y) => {
      await page.locator("#workspace.reading").waitFor({ state: "hidden" });
      assert(await target.evaluate((el) => el === document.activeElement));
      const actual = await position(target);
      assert(
        Math.abs(actual - y) <= 2,
        `Expected the focused row at ${y}px, got ${actual}px`,
      );
    };
    await row(21).waitFor();
    const more = page.locator("#more-sessions"),
      back = page.locator("#back");
    const query = page.locator("#query"),
      grouping = page.locator("#grouping");
    for (const [term, target, pages] of [
      ["Older", 83, 1],
      ["Older", 113, 2],
      [threads[91].id, 91, 1],
    ]) {
      await query.fill("");
      await query.fill(term);
      const lookup = page.locator("#catalog-lookup");
      for (let i = 0; i < pages; i++) {
        if (i)
          await lookup
            .getByText("More title matches", { exact: true })
            .waitFor();
        if (phone) await lookup.tap();
        else await lookup.press("Enter");
      }
      await row(target).waitFor();
      const matches = page.locator("#session-list .session-row");
      const resultIds = await matches.evaluateAll((rows) =>
        rows.map((r) => r.dataset.threadId),
      );
      const top = await open(target);
      await page.reload();
      await page
        .getByRole("heading", { name: threads[target].name, exact: true })
        .waitFor();
      if (pages === 2) await page.goBack();
      else if (phone) await back.tap();
      else await back.press("Enter");
      await assert.doesNotReject(
        page.waitForFunction(
          ([id, expected]) =>
            document.activeElement?.dataset.threadId === id &&
            JSON.stringify(
              [...document.querySelectorAll("#session-list .session-row")].map(
                (r) => r.dataset.threadId,
              ),
            ) === JSON.stringify(expected),
          [threads[target].id, resultIds],
          { timeout: 6000 },
        ),
        "Back after reload must restore the explicit lookup results and focus",
      );
      assert.equal(await query.inputValue(), term);
      await returned(row(target), top);
      // Refresh an explicit lookup while the list itself is open.
      if (pages === 1) {
        await row(target).press("Home");
        await page.waitForFunction(() => document.getElementById("catalog").scrollTop === 0);
      }
      await page.reload();
      const sameMatches = () =>
        page.waitForFunction(
          (ids) =>
            JSON.stringify(
              [...document.querySelectorAll("#session-list .session-row")].map(
                (node) => node.dataset.threadId,
              ),
            ) === JSON.stringify(ids),
          resultIds,
          { timeout: 6000 },
        );
      await sameMatches();
      assert.equal(await query.inputValue(), term);
      if (pages === 1) {
        assert.equal(await page.locator("#catalog").evaluate((node) => node.scrollTop), 0);
      } else {
        const originalSocket = socket;
        const initialDocument = await page.evaluateHandle(() => document);
        originalSocket.close({ code: 1001, reason: "Reconnect" });
        await page.waitForFunction(
          () => document.querySelector("#connection").dataset.state === "disconnected",
        );
        await page.waitForFunction(
          () => document.querySelector("#connection").dataset.state === "connected",
        );
        await sameMatches();
        assert.notEqual(socket, originalSocket);
        assert(await initialDocument.evaluate((previous) => previous === document));
        await initialDocument.dispose();
      }
      assert(await page.evaluate(() => !document.activeElement?.closest(".session-row")));
    }
    await query.fill("Weekly");
    await grouping.selectOption("directory");
    for (const [index, gateway] of [
      [8, false],
      [54, false],
      [54, true],
    ]) {
      while (!(await row(index).count())) {
        const count = await page.locator("#session-list .session-row").count();
        await more.click();
        await page.waitForFunction(
          (count) =>
            document.querySelectorAll("#session-list .session-row").length > count,
          count,
        );
      }
      const target = row(index);
      await target.locator(".snippet-line.agent").waitFor();
      await center(target);
      pageLimits.length = 0;
      const [, anchor] = await Promise.all([
        page.waitForNavigation(),
        page.evaluate((gateway) => {
          const top = document.getElementById("catalog").getBoundingClientRect().top;
          const rows = document.querySelectorAll(".session-entry:not([hidden]) .session-row");
          const row = [...rows].find((node) => node.getBoundingClientRect().top >= top);
          const position = { id: row.dataset.threadId, y: row.getBoundingClientRect().top - top };
          if (gateway) {
            const proceed = window.dispatchEvent(
              new Event("codex:before-reconnect-reload", { cancelable: true }),
            );
            if (proceed) location.replace(location.href);
          } else location.reload();
          return position;
        }, gateway),
      ]);
      await page.waitForFunction(
        ({ id, y }) => {
          const row = document.getElementById(`session-entry-${id}`)?.querySelector(".session-row");
          const top = document.getElementById("catalog").getBoundingClientRect().top;
          return row && Math.abs(row.getBoundingClientRect().top - top - y) <= 2;
        },
        anchor,
        { timeout: 7000 },
      );
      assert.equal(await query.inputValue(), "Weekly");
      assert.equal(await grouping.inputValue(), "directory");
      assert(await page.evaluate(() => !document.activeElement?.closest("#session-list")));
      assert(Math.max(...pageLimits) <= (index < 25 ? 25 : 75));
    }
    for (const [i, viaHistory] of [
      [7, false],
      [38, true],
      [111, false],
    ]) {
      while (!(await row(i).count())) {
        const count = await page.locator("#session-list .session-row").count();
        await more.click();
        await page.waitForFunction(
          (count) =>
            document.querySelectorAll("#session-list .session-row").length >
            count,
          count,
        );
        await page.waitForFunction(() => {
          const more = document.getElementById("more-sessions");
          return (
            !more.hasAttribute("aria-disabled") &&
            document.activeElement !== more
          );
        });
      }
      await row(i).waitFor();
      await row(i).locator(".snippet-line.agent").waitFor();
      const y = await open(i);
      // Loaded neighbors can appear with a deep row before its saved catalog page is fetched.
      loadedIds = i === 111
        ? threads.slice(i - 1, i + 2).map((thread) => thread.id)
        : [threads[i].id];
      delayedPreviews = true;
      await page.reload();
      await page
        .locator("#conversation-title")
        .getByText(threads[i].name, { exact: true })
        .waitFor();
      pageLimits.length = 0;
      if (viaHistory) await watchReturn(threads[i].id, y);
      if (viaHistory) await page.goBack();
      else await back.click();
      await page.locator("#workspace.reading").waitFor({ state: "hidden" });
      await page.waitForFunction(
        (id) => document.activeElement?.dataset.threadId === id,
        threads[i].id,
      );
      if (i > 25) await row(i - 1).waitFor();
      await row(i).locator(".snippet-line.agent").waitFor();
      await page.waitForFunction(
        ({ id, y }) => {
          const target = document
            .getElementById(`session-entry-${id}`)
            ?.querySelector(".session-row");
          const catalog = document.getElementById("catalog");
          return (
            target === document.activeElement &&
            Math.abs(
              target.getBoundingClientRect().top -
                catalog.getBoundingClientRect().top -
                y,
            ) <= 2
          );
        },
        { id: threads[i].id, y },
      );
      await page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
      await returned(row(i), y);
      if (viaHistory) {
        const positions = await page.evaluate(() => window.returnFrames);
        assert(
          positions.every((top) => Math.abs(top - y) <= 2),
          `Expected the returned row at ${y}px on every frame, got ${positions.join(", ")}`,
        );
      }
      delayedPreviews = false;
      assert.equal(await query.inputValue(), "Weekly");
      assert.equal(await grouping.inputValue(), "directory");
      assert.equal(
        pageLimits.some((limit) => limit > 25),
        i > 25,
      );
      assert(pageLimits.every((limit) => limit <= 100));
      if (i === 111) {
        assert(pageLimits.includes(100));
        assert(pageLimits.every((limit) => ![50, 75].includes(limit)),
          "a deep bookmark skips intermediate catalog refreshes");
      }
    }
    for (const cancel of ["Preferences", "selection"]) {
      await open(38);
      await page.reload();
      await page
        .locator("#conversation-title")
        .getByText(threads[38].name, { exact: true })
        .waitFor();
      const started = new Promise((resolve) => {
        pageStarted = resolve;
      });
      await back.click();
      await started;
      const preferences = page.getByRole("dialog", { name: "Preferences" });
      if (cancel === "Preferences") {
        await page.locator("#preferences").click();
        await preferences.waitFor();
      } else {
        await page.locator("#select-sessions").click();
        await row(3).click();
      }
      const scroll = await page
        .locator("#catalog")
        .evaluate((el) => el.scrollTop);
      releasePage();
      await row(37).waitFor({ state: "attached" });
      await page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
      assert.equal(
        await page.locator("#catalog").evaluate((el) => el.scrollTop),
        scroll,
      );
      if (cancel === "Preferences") {
        assert(
          await preferences.evaluate((n) => n.contains(document.activeElement)),
        );
        await preferences
          .getByRole("button", { name: "Cancel", exact: true })
          .click();
      } else {
        assert(
          await row(3).evaluate(
            (el) =>
              el === document.activeElement && el.hasAttribute("data-selected"),
          ),
        );
        await page.locator("#clear-session-selection").click();
      }
    }
    const fresh = await context.newPage();
    await fixture(threads.map((t) => t.id))(fresh);
    await fresh.goto(`${origin}/?thread=${threads[38].id}#token=test`);
    await fresh.locator("#back").click();
    await fresh.locator("#workspace.reading").waitFor({ state: "hidden" });
    assert.equal(
      await fresh.evaluate(() => history.state?.catalogReturn),
      undefined,
    );
    await fresh.close();
    loadedIds = [];
    await query.fill("");
    await grouping.selectOption("recent");
    while (!(await row(119).count())) {
      const count = await page.locator("#session-list .session-row").count();
      await more.click();
      await page.waitForFunction(
        (n) =>
          document.querySelectorAll("#session-list .session-row").length > n,
        count,
      );
    }
    const far = row(103);
    const farTop = await open(103);
    if (phone) await back.tap();
    else await page.goBack();
    await page.locator("#workspace.reading").waitFor({ state: "hidden" });
    const settled = await page.evaluate(
      async ({ id, top }) => {
        let stable = 0;
        for (let frame = 0; frame < 60; frame++) {
          await new Promise(requestAnimationFrame);
          const row = document
            .getElementById(`session-entry-${id}`)
            ?.querySelector(".session-row");
          const pane = document.getElementById("catalog");
          const y =
            row?.getBoundingClientRect().top - pane.getBoundingClientRect().top;
          stable =
            row === document.activeElement && Math.abs(y - top) <= 2
              ? stable + 1
              : 0;
          if (stable === 4) return true;
        }
        return false;
      },
      { id: threads[103].id, top: farTop },
    );
    assert(
      settled,
      "Back must keep the focused row at its saved position as the catalog widens",
    );
    await returned(far, farTop);
    for (const viaHistory of [false, true]) {
      const y = await open(16);
      if (viaHistory) await page.goBack();
      else await page.locator("#back").click();
      await returned(row(16), y);
    }
    const yUpdated = await open(15);
    threads[15].name = "Review the updated report";
    socket.send(
      JSON.stringify({
        method: "thread/name/updated",
        params: { threadId: threads[15].id, threadName: threads[15].name },
      }),
    );
    await page
      .locator("#conversation-title")
      .getByText(threads[15].name)
      .waitFor();
    await page.locator("#back").click();
    await returned(row(15), yUpdated);
    if (!phone) {
      await open(14);
      // Accept keyboard input in the split list before Back's scheduled layout.
      await page.evaluate(() => window.holdCatalogRender(true));
      await back.press("Enter");
      await page.keyboard.press("/");
      await page.keyboard.press("ArrowDown");
      const target = page.locator(".session-row:focus");
      const targetId = await target.getAttribute("data-thread-id");
      const targetRow = page.locator(
        `.session-row[data-thread-id="${targetId}"]`,
      );
      const split = await targetRow.boundingBox();
      await page.keyboard.press("Shift+F10");
      await page.keyboard.press("r");
      const rename = page.getByRole("menuitem", { name: "Rename", exact: true });
      assert(await rename.evaluate((el) => el === document.activeElement));
      await page.evaluate(() => window.holdCatalogRender(false));
      await page.locator("#workspace.reading").waitFor({ state: "hidden" });
      const wide = await targetRow.boundingBox();
      assert(wide.width > split.width && wide.y < page.viewportSize().height);
      const menu = await page.locator("#row-menu").boundingBox();
      assert(menu && Math.abs(menu.x - wide.x) <= 1, "menu follows its row");
      assert(await rename.evaluate((el) => el === document.activeElement));
      await page.keyboard.press("Enter");
      assert.equal(
        await page.getByLabel("Session name", { exact: true }).inputValue(),
        threads.find((t) => t.id === targetId).name,
      );
      await page.keyboard.press("Escape");
      await open(14);
      const sidebarRow = row(13);
      await center(sidebarRow);
      await sidebarRow.click();
      await page
        .locator("#conversation-title")
        .getByText(threads[13].name, { exact: true })
        .waitFor();
      await page.locator("#back").click();
      await returned(sidebarRow, await openingPosition(13));
      await open(14);
      await query.evaluate((field) => {
        document.getElementById("back").click();
        field.focus();
        field.setRangeText("Week", 0, field.value.length, "end");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#workspace.reading").waitFor({ state: "hidden" });
      await page.keyboard.type("ly");
      assert.equal(await query.inputValue(), "Weekly");
      assert(await query.evaluate((field) => field === document.activeElement));
      await query.fill("");
      await open(14);
      const anchor = row(12);
      const wheelTop = await anchor.evaluate((target) => {
        document.getElementById("back").click();
        const catalog = document.getElementById("catalog");
        catalog.dispatchEvent(
          new WheelEvent("wheel", { bubbles: true, deltaY: 270 }),
        );
        const top = () =>
          target.getBoundingClientRect().top - catalog.getBoundingClientRect().top;
        catalog.scrollTop += top() - 8;
        return top();
      });
      await page.locator("#workspace.reading").waitFor({ state: "hidden" });
      assert(Math.abs((await position(anchor)) - wheelTop) <= 2);
    }
    // The active filter can lose the session while the reader is in its conversation.
    await page.locator('[data-filter="working"]').click();
    // Scroll anchoring can move the catalog between a row click and the scheduled render.
    await page.evaluate(() =>
      document.getElementById("session-list").addEventListener(
        "click",
        () => {
          document.getElementById("catalog").scrollTop = 0;
        },
        { once: true },
      ),
    );
    const y = await open(17);
    threads[17].status = { type: "idle" };
    socket.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { threadId: threads[17].id, status: threads[17].status },
      }),
    );
    if (phone) {
      await page.locator("#session-details-toggle").tap();
      await page.locator('#thread-status .pill[data-status="idle"]').waitFor();
    } else await row(17).waitFor({ state: "detached" });
    await back.click();
    await returned(row(18), y);
    await row(17).waitFor({ state: "detached" });
    if (phone) await row(18).tap();
    else {
      const restored = row(18);
      let box = await restored.boundingBox();
      let x = box.x + box.width / 2, y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, Math.max(0, box.y - 10), { steps: 4 });
      await page.mouse.up();
      assert(await page.locator("#workspace.reading").isHidden(), "dragging off cancels the press");
      await restored.focus();
      box = await restored.boundingBox();
      x = box.x + box.width / 2;
      y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await restored.evaluate((el, point) => {
        const shift = point.y < window.innerHeight / 2 ? 100 : -100;
        el.closest("li").style.transform = `translateY(${shift}px)`;
        if (el.contains(document.elementFromPoint(point.x, point.y)))
          throw Error("The restored row still covers the pointer.");
      }, { x, y });
      await page.mouse.up();
      await restored.evaluate(el => { el.closest("li").style.transform = ""; });
    }
    await page.getByRole("heading", { name: threads[18].name, exact: true }).waitFor();
    const reopenedAt = phone ? y : await openingPosition(18);
    await back.click();
    await returned(row(18), reopenedAt);
    await row(18).press("ArrowDown");
    assert(await row(19).evaluate((el) => el === document.activeElement));
    const yArchived = await open(13);
    archived.add(threads[13].id);
    socket.send(
      JSON.stringify({
        method: "thread/archived",
        params: { threadId: threads[13].id },
      }),
    );
    await returned(row(14), yArchived);
  } finally {
    await context.close();
  }
}
async function checkPendingPreviewReturn(browser) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 640 } });
  const ids = Array.from({ length: 50 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`);
  const id = ids[12];
  let previewReads = 0;
  try {
    await fixture(ids, ({ method }) => {
      if (method !== "thread/turns/list" && method !== "thread/items/list") return false;
      previewReads++;
      return true;
    })(page);
    await page.goto(origin + "/#token=fixture");
    const row = page.locator(`.session-row[data-thread-id="${id}"]`);
    await row.waitFor();
    await expect.poll(() => previewReads).toBeGreaterThan(0);
    const top = await row.evaluate(button => {
      const pane = document.getElementById("catalog");
      pane.style.overflowAnchor = "none";
      button.focus({ preventScroll: true });
      pane.scrollTop += button.getBoundingClientRect().top - pane.getBoundingClientRect().top - 200;
      return button.getBoundingClientRect().top - pane.getBoundingClientRect().top;
    });
    await row.press("Enter");
    await page.getByRole("heading", { name: "Fixture 12", exact: true }).waitFor();
    await page.locator("#back").click();
    const atBookmark = ({ id, top }) => {
      const button = document.querySelector(`.session-row[data-thread-id="${id}"]`);
      const y = button.getBoundingClientRect().top - document.getElementById("catalog").getBoundingClientRect().top;
      return document.activeElement === button && Math.abs(y - top) <= 2;
    };
    await page.waitForFunction(atBookmark, { id, top });
    const displaced = await row.evaluate(async button => {
      for (let n = 0; n < 8; n++) await new Promise(requestAnimationFrame);
      const above = button.closest("li").previousElementSibling;
      const before = button.getBoundingClientRect().top;
      above.style.minHeight = `${above.getBoundingClientRect().height + 110}px`;
      return button.getBoundingClientRect().top - before;
    });
    assert(displaced > 100);
    await page.waitForFunction(atBookmark, { id, top }, { timeout: 2500 });
    await row.hover();
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(({ id, top }) => {
      const button = document.querySelector(`.session-row[data-thread-id="${id}"]`);
      return button.getBoundingClientRect().top - document.getElementById("catalog").getBoundingClientRect().top < top - 20;
    }, { id, top });
    assert(await row.evaluate(async (button, top) => {
      const pane = document.getElementById("catalog");
      button.closest("li").previousElementSibling.style.minHeight = "";
      for (let n = 0; n < 5; n++) await new Promise(requestAnimationFrame);
      return document.activeElement === button && button.getBoundingClientRect().top - pane.getBoundingClientRect().top < top - 20;
    }, top), "a deliberate scroll releases the bookmark");
  } finally {
    await page.close();
  }
}

async function checkImmediateDeparture(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1120, height: 750 },
    isMobile: phone,
    hasTouch: phone,
  });
  const threads = Array.from({ length: 90 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    name: `Ledger ${i + 1}`,
    cwd: "/studio/ledger",
    status: { type: "idle" },
    updatedAt: 1700000000 - i,
    canAcceptDirectInput: true,
    historyMode: "paginated",
  }));
  const pageLimits = [];
  try {
    await fixture([], ({ id, method, params, peer: socket }) => {
      let result;
      if (method === "web/catalogViews/owner")
        result = { owner: "a".repeat(64) };
      else if (method === "web/preferences/get")
        result = {
          colorScheme: "light",
          palette: "github",
          mobileFontSizes: { other: 24 },
        };
      else if (method === "thread/list") {
        const list =
          params.archived || params.sectionId || params.sourceKinds?.length
            ? []
            : threads;
        const start = Number(params.cursor ?? 0),
          end = start + params.limit;
        if (list.length) pageLimits.push(end);
        result = {
          data: list.slice(start, end),
          nextCursor: end < list.length ? String(end) : null,
        };
      } else return false;
      socket.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    const list = page.locator("#session-list .session-row");
    const nextPage = page.locator("#more-sessions:not([aria-disabled])");
    const target = threads[53].id;
    for (const how of ["reload", "gateway", "top", "browser reload"]) {
      await page.goto(`${origin}/?case=${how}#token=fixture`);
      await list.first().waitFor();
      for (const required of [50, 75]) {
        if ((await list.count()) >= required) continue;
        await nextPage.waitFor();
        await nextPage.evaluate((n) => n.click());
        await page.waitForFunction(
          (n) =>
            document.querySelectorAll("#session-list .session-row").length >= n,
          required,
        );
      }
      // Deliver the prior scroll before changing position and navigating in one task.
      await list.nth(7).evaluate((row) => row.scrollIntoView({ block: "start" }));
      await page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
      pageLimits.length = 0;
      if (how === "browser reload") {
        await list.nth(53).evaluate((row) => {
          const catalog = document.getElementById("catalog");
          catalog.scrollTop += row.getBoundingClientRect().top - catalog.getBoundingClientRect().top - 8;
          // A geometry change after beforeunload must not overwrite the reader's visible row.
          window.addEventListener("beforeunload", () => {
            catalog.scrollTop += 60;
            catalog.dispatchEvent(new Event("scroll"));
          }, { once: true });
        });
        await page.reload();
      } else await Promise.all([
        page.waitForNavigation(),
        page.evaluate(
          ({ how, id }) => {
            const c = document.getElementById("catalog");
            if (how === "top") c.scrollTop = 0;
            else {
              const node = document.querySelector(
                `.session-row[data-thread-id="${id}"]`,
              );
              c.scrollTop +=
                node.getBoundingClientRect().top -
                c.getBoundingClientRect().top -
                8;
            }
            if (how === "gateway") {
              const proceed = window.dispatchEvent(
                new Event("codex:before-reconnect-reload", { cancelable: true }),
              );
              if (proceed) location.replace("/?rotation=fixture#token=fixture");
            } else location.reload();
          },
          { how, id: target },
        ),
      ]);
      await list.first().waitFor();
      if (how === "top") {
        await page.waitForTimeout(180);
        assert.equal(
          await page.locator("#catalog").evaluate((n) => n.scrollTop),
          0,
        );
        assert(pageLimits.every((n) => n <= 25));
      } else {
        await page.waitForFunction(
          (id) => {
            const c = document.getElementById("catalog");
            const node = document.querySelector(
              `.session-row[data-thread-id="${id}"]`,
            );
            return (
              node &&
              Math.abs(
                node.getBoundingClientRect().top -
                  c.getBoundingClientRect().top -
                  8,
              ) <= 2
            );
          },
          target,
          { timeout: 4500 },
        );
        assert(pageLimits.every((n) => n <= 75));
      }
    }
  } finally {
    await page.close();
  }
}

(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch(
    engine === chromium
      ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
      : {},
  );
  try {
    await checkPendingPreviewReturn(browser);
    for (const phone of [false, true]) {
      await check(browser, phone);
      await checkImmediateDeparture(browser, phone);
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
