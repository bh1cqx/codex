const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function checkViewportEdge(browser) {
  const page = await browser.newPage({ viewport: { width: 1024, height: 620 } });
  try {
    const ids = Array.from({ length: 25 }, (_, index) => "edge-" + index);
    const reads = new Set();
    await fixture(ids, ({ method, params }) => {
      if (method === "thread/turns/list") reads.add(params.threadId);
    })(page);
    await page.goto(origin + "/#token=test");
    const row = page.locator(".session-face").nth(18);
    await row.waitFor({ state: "attached" });
    assert(!reads.has(ids[18]));
    await row.evaluate(async face => {
      const pane = document.getElementById("catalog");
      const bottom = pane.getBoundingClientRect().top + pane.clientTop + pane.clientHeight;
      pane.scrollTop += face.getBoundingClientRect().top - bottom;
      // Account for the fractional position left after scrolling in whole pixels.
      face.style.transform = `translateY(${bottom - face.getBoundingClientRect().top}px)`;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (Math.abs(face.getBoundingClientRect().top - bottom) > 0.01)
        throw new Error("The row did not touch the catalog edge");
      pane.scrollTop += 2;
    });
    await row.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert(reads.has(ids[18]), "A row entering from the viewport edge should request its preview");
  } finally {
    await page.close();
  }
}

async function check(browser, touch) {
  const context = await browser.newContext({
    viewport: { width: touch ? 320 : 1280, height: 740 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    const page = await context.newPage();
    const rows = Array.from({ length: 320 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      name: touch && index > 25 && index % 3 === 0
        ? `Review ${index} with a long title that wraps over several lines on a phone`
        : `Review ${index}`,
      updatedAt: 1700000000 - index,
      cwd: index < 280 ? "/project" : "/review",
      status: { type: "idle" },
      source: "cli",
      historyMode: "paginated",
    }));
    const ids = rows.map((row) => row.id);
    let socket, pins = [];
    const previewReads = new Set();
    await fixture(ids, ({ peer, id, method, params }) => {
      socket = peer;
      if (method === "thread/turns/list") previewReads.add(params.threadId);
      if (method === "thread/resume") {
        const thread = rows.find((entry) => entry.id === params.threadId);
        peer.send(
          JSON.stringify({
            id,
            result: {
              thread,
              initialTurnsPage: { data: [], nextCursor: null },
            },
          }),
        );
        return true;
      }
      if (method === "thread/loaded/list") {
        peer.send(
          JSON.stringify({ id, result: { data: ids, nextCursor: null } }),
        );
        return true;
      }
      if (method !== "thread/list") return false;
      const offset = Number(params.cursor || 0);
      const data = params.includedThreadIds
        ? rows.filter((row) => params.includedThreadIds.includes(row.id))
        : params.sectionId ? pins
          : params.sourceKinds.length ? [] : rows.slice(offset, offset + params.limit);
      peer.send(
        JSON.stringify({
          id,
          result: {
            data,
            nextCursor:
              data.length > 0 &&
              !params.includedThreadIds && !params.sectionId &&
              offset + data.length < rows.length
                ? String(offset + data.length)
                : null,
            readStates: {},
          },
        }),
      );
      return true;
    })(page);
    await page.addInitScript(() => {
      window.catalogInsertions = [];
      new MutationObserver((changes) => {
        for (const change of changes)
          if (change.target.id === "session-list" && change.addedNodes.length)
            window.catalogInsertions.push(change.addedNodes.length);
      }).observe(document, { childList: true, subtree: true });
    });
    await page.goto(origin + "/#token=test");
    if (touch) await page.addStyleTag({ content: ":root { --other-font-size: 18px !important; }" });
    const last = page.locator(`#session-entry-${ids.at(-1)}`);
    await last.waitFor({ state: "attached" });
    // Confirmed recent rows can paint before the loaded-session lookup finishes.
    const insertions = await page.evaluate(() => window.catalogInsertions);
    assert(
      insertions.length === 1 || insertions.length === 2 && insertions[0] === 25,
      "Each catalog page attaches its rows in a single batch",
    );
    assert.equal(insertions.reduce((total, count) => total + count, 0), rows.length);
    if (touch) {
      const query = page.locator("#query");
      const laidOutOldPage = await query.evaluate((field, title) => {
        const pane = document.getElementById("catalog");
        const list = document.getElementById("session-list");
        const count = list.childElementCount;
        const scroll = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
        let expanded = false;
        Object.defineProperty(pane, "scrollTop", {
          configurable: true,
          get() {
            expanded ||= list.childElementCount === count && !list.hasAttribute("data-default-page");
            return scroll.get.call(this);
          },
          set(value) { scroll.set.call(this, value); },
        });
        try {
          field.value = title;
          field.dispatchEvent(new Event("input", { bubbles: true }));
        } finally {
          delete pane.scrollTop;
        }
        return expanded;
      }, rows.at(-1).name);
      assert.equal(laidOutOldPage, false, "Narrowing a search must not lay out the full loaded catalog");
      assert.equal(await page.locator("#session-list .session-row").count(), 1);
      assert(!await page.locator("#session-list").evaluate(list => list.hasAttribute("data-default-page")));
      await query.fill("");
      assert(await page.locator("#session-list").evaluate(list => list.hasAttribute("data-default-page")));
    }
    if (await page.evaluate(() => CSS.supports("content-visibility", "auto"))) {
      // The last row stays mounted and contributes height while its contents skip layout.
      await page.waitForFunction(
        () => {
          const row = document.querySelector(
            "#session-list .session-entry:last-child .session-row",
          );
          return (
            row &&
            !row.checkVisibility({ contentVisibilityAuto: true }) &&
            row.closest("li").getBoundingClientRect().height >= 48
          );
        },
        undefined,
        { timeout: 4000 },
      );
      await page.locator("#switch-session").click();
      const field = page.locator("#navigator-search");
      await field.fill("Review");
      const finalOption = page.locator(`#navigator-session-${ids.at(-1)}`);
      await finalOption.waitFor({ state: "attached" });
      await page.waitForFunction(() => {
        const title = document.querySelector("#navigator-list > :last-child strong");
        return title && !title.checkVisibility({ contentVisibilityAuto: true });
      });
      await finalOption.scrollIntoViewIfNeeded();
      await page.waitForFunction(({ id, title }) =>
        document.getElementById(`navigator-session-${id}`)?.querySelector("strong").innerText === title,
      { id: ids.at(-1), title: rows.at(-1).name });
      await field.fill(rows.at(-1).name);
      await page.waitForFunction(() => document.querySelectorAll("#navigator-list .navigator-option").length === 1);
      assert(await finalOption.evaluate((node) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }));
      await field.press("Escape");
    }
    if (touch && (await page.evaluate(() => CSS.supports("content-visibility", "auto")))) {
      const face = last.locator(":scope > .session-face");
      const layout = () => face.evaluate(node => getComputedStyle(node).contentVisibility);
      const select = page.locator("#select-sessions");
      await select.tap();
      assert.equal(await layout(), "visible");
      await select.tap();
      assert.equal(await layout(), "auto");
      const query = page.locator("#query");
      await query.fill("Review");
      await page.waitForFunction(() => !document.querySelector("#session-list[data-default-page]"));
      assert.equal(await layout(), "visible");
      await query.fill("");
      await page.locator("#session-list[data-default-page]").waitFor();
    }
    const sessions = page.locator("#session-list .session-row");
    const catalog = page.locator("#catalog");
    const focusId = () =>
      page.evaluate(() => document.activeElement.dataset.threadId);
    const scrollTop = () => catalog.evaluate((node) => node.scrollTop);
    const preview = page.getByRole("dialog", { name: "Session preview" });
    await sessions.nth(0).press("p");
    await preview.waitFor();
    for (let frame = 0; previewReads.size < ids.length && frame < 1500; frame++)
      await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(previewReads.size, ids.length, "The fixture warmed the complete session list");
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const observed = await page.evaluateHandle(() => {
      const find = document.getElementById;
      const rows = new Set();
      document.getElementById = function (id) {
        if (id.startsWith("session-entry-")) rows.add(id);
        return find.call(this, id);
      };
      return { rows, restore: () => { document.getElementById = find; } };
    });
    for (let index = 0; index < 3; index++) {
      socket.send(JSON.stringify({
        method: "web/preferences/changed",
        params: { colorScheme: "system", palette: "github", resourceMounts: ["/", "/vol-" + index] },
      }));
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    }
    const lookedUp = await observed.evaluate((probe) => { probe.restore(); return probe.rows.size; });
    await observed.dispose();
    assert(lookedUp <= 2, `An unrelated repaint looked up ${lookedUp} distinct session rows`);
    await preview.getByRole("button", { name: "Close" }).click();
    await page.locator("#query").focus();
    await catalog.evaluate(pane => { pane.scrollTop = 0; });
    const setStatus = (i, status) => {
      rows[i].status = status;
      socket.send(JSON.stringify({ method: "thread/status/changed", params: { threadId: ids[i], status } }));
    };
    const badge = (i, status) => page.locator(`#session-entry-${ids[i]} .session-row > .pill[data-status="${status}"]`);
    async function checkLiveChanges() {
      const statusUpdates = await page.evaluateHandle(() => {
        const visited = new Set(), toggle = Element.prototype.toggleAttribute;
        Element.prototype.toggleAttribute = function (key, ...args) {
          if (key === "data-query-result" && this.matches(".session-row")) visited.add(this.dataset.threadId);
          return toggle.call(this, key, ...args);
        };
        return () => { Element.prototype.toggleAttribute = toggle; return [...visited]; };
      });
      setStatus(1, { type: "active", activeFlags: [] });
      setStatus(2, { type: "notLoaded" });
      await badge(1, "working").waitFor({ state: "attached" });
      await badge(2, "saved").waitFor({ state: "attached" });
      assert.equal(await page.locator('#session-activity [data-scope="working"] .count').textContent(), "1");
      assert.equal(await page.locator('#filters [data-filter="idle"] .count').textContent(), String(rows.length - 2));
      rows[1].name = pins.length ? "Pinned field notes" : "Field notes";
      socket.send(JSON.stringify({ method: "thread/name/updated", params: { threadId: ids[1], threadName: rows[1].name } }));
      await page.locator(`#session-entry-${ids[1]} .row-more[aria-label="Actions for ${rows[1].name}"]`).waitFor({ state: "attached" });
      const unread = page.locator(`#session-entry-${ids[2]} .unread-dot`);
      for (const firstUnread of [{ type: "turn", turnId: "review" }, null]) {
        rows[2].readState = { revision: firstUnread ? "unread" : "read", firstUnread };
        socket.send(JSON.stringify({ method: "thread/readState/changed", params: { threadId: ids[2], readState: rows[2].readState } }));
        await unread.waitFor({ state: firstUnread ? "attached" : "detached" });
        assert.equal(await page.locator('#filters [data-filter="unread"] .count').textContent(), firstUnread ? "1" : "0");
      }
      for (const i of [1, 2]) setStatus(i, { type: "idle" });
      for (const i of [1, 2]) await badge(i, "idle").waitFor({ state: "attached" });
      const visited = await statusUpdates.evaluate(restore => restore());
      await statusUpdates.dispose();
      const layout = pins.length ? "folded pins with keyboard focus" : "ungrouped";
      assert.deepEqual(visited.sort(), ids.slice(1, 3), `Live edits should update only the changed rows (${layout})`);
    }
    await checkLiveChanges();
    pins = rows.slice(0, 2);
    await page.locator("#refresh").click();
    const pinned = page.locator('.group-toggle[data-group="pinned"]');
    await pinned.click();
    await page.waitForFunction(id => document.getElementById("session-entry-" + id).hidden, ids[1]);
    await page.keyboard.press("Tab");
    const middle = sessions.nth(140);
    await middle.evaluate(row => row.scrollIntoView({ block: "center" }));
    await middle.focus();
    await page.waitForFunction(id => document.activeElement.dataset.threadId === id &&
      document.activeElement.matches(":focus-visible") && document.getElementById("catalog").scrollTop > 0, ids[140]);
    const y = () => middle.evaluate(row => row.getBoundingClientRect().top);
    const initialY = await y();
    await checkLiveChanges();
    setStatus(1, { type: "active", activeFlags: ["waitingOnApproval"] });
    await pinned.locator(".group-waiting", { hasText: "1 waiting" }).waitFor({ state: "attached" });
    assert.equal(await pinned.getAttribute("aria-expanded"), "false");
    assert(await badge(1, "approval").evaluate(node => node.closest(".session-entry").hidden));
    assert.equal(await focusId(), ids[140]);
    assert(Math.abs(await y() - initialY) <= 2, "A status update should preserve a scrolled row's reading position");
    setStatus(1, { type: "idle" });
    await badge(1, "idle").waitFor({ state: "attached" });
    pins = [];
    await page.locator("#refresh").click();
    await pinned.waitFor({ state: "detached" });
    const centerHit = () => {
      const row = document.activeElement;
      const { left, top, width, height } = row.getBoundingClientRect();
      return row.contains(document.elementFromPoint(left + width / 2, top + height / 2));
    };
    const closePreviewAt = async (index) => {
      await page.keyboard.press("Escape");
      await preview.waitFor({ state: "hidden" });
      assert.equal(await focusId(), ids[index]);
      await page.waitForFunction(centerHit, undefined, { timeout: 4000 });
    };
    await sessions.first().press("p");
    await preview.waitFor();
    for (let i = 0; i < 20; i++) await page.keyboard.press("ArrowRight");
    await closePreviewAt(20);
    for (const edge of ["above", "below", "center"]) {
      await sessions.nth(20).evaluate((node, edge) => {
        const pane = document.getElementById("catalog");
        const view = pane.getBoundingClientRect();
        const row = node.getBoundingClientRect();
        const top = edge === "above" ? view.top + 8 - row.height
          : edge === "below" ? view.bottom - 8 : view.top + (view.height - row.height) / 2;
        pane.scrollTop += row.top - top;
      }, edge);
      await sessions.nth(edge === "above" ? 21 : 19).evaluate((row) => row.focus({ preventScroll: true }));
      await page.keyboard.press("p");
      await preview.waitFor();
      await page.keyboard.press(edge === "above" ? "ArrowLeft" : "ArrowRight");
      const beforeClose = await scrollTop();
      await closePreviewAt(20);
      if (edge === "center") assert(Math.abs(await scrollTop() - beforeClose) <= 1);
    }
    if (touch) {
      await page.locator("#grouping").selectOption("directory");
      await sessions.nth(20).evaluate((node) => node.scrollIntoView({ block: "end" }));
      const jump = page.locator("#catalog-group-jump");
      await jump.waitFor();
      await sessions.nth(20).evaluate((node) => {
        const pane = document.getElementById("catalog");
        const row = node.getBoundingClientRect();
        const button = document.getElementById("catalog-group-jump").getBoundingClientRect();
        pane.scrollTop += row.top + row.height / 2 - button.top - button.height / 2;
      });
      await page.waitForFunction(() => {
        const row = document.querySelectorAll("#session-list .session-row")[20];
        const box = row.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return document.getElementById("catalog-group-jump").contains(hit);
      }, undefined, { timeout: 4000 });
      await sessions.nth(19).evaluate((row) => row.focus({ preventScroll: true }));
      await page.keyboard.press("p");
      await preview.waitFor();
      await preview.getByRole("button", { name: "Next session" }).tap();
      await closePreviewAt(20);
      await page.locator("#grouping").selectOption("recent");
    }
    await sessions.nth(4).focus();
    const before = await scrollTop();
    await page.keyboard.press("PageDown");
    const down = await scrollTop();
    const next = ids.indexOf(await focusId());
    assert(next > 5 && next < ids.length - 1);
    assert(down - before > (await catalog.boundingBox()).height / 2);
    await page.keyboard.press("ArrowDown");
    assert.equal(await focusId(), ids[next + 1]);
    assert(
      Math.abs((await scrollTop()) - down) <
        (await sessions.nth(next).boundingBox()).height,
    );
    await page.keyboard.press("PageUp");
    assert(ids.indexOf(await focusId()) < next);
    assert((await scrollTop()) < down);
    await page.keyboard.press("End");
    const row = last.locator(".session-row");
    const visibleLast = () =>
      page.waitForFunction((id) => {
        const button = document.activeElement;
        const bounds = button.getBoundingClientRect();
        return (
          button.dataset.threadId === id &&
          bounds.top >=
            document.getElementById("catalog").getBoundingClientRect().top &&
          bounds.bottom <= innerHeight &&
          button.contains(
            document.elementFromPoint(
              bounds.x + bounds.width / 2,
              bounds.y + bounds.height / 2,
            ),
          )
        );
      }, ids.at(-1));
    await visibleLast();
    await page.locator("#more-sessions").waitFor();
    await page.locator("#catalog-filter-jump").waitFor();
    // Scrolling by hand leaves keyboard focus on the last session.
    await catalog.evaluate((node) => {
      node.scrollTop = 0;
    });
    await page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
    );
    assert.equal(await scrollTop(), 0);
    assert.equal(await focusId(), ids.at(-1));
    await page.keyboard.press("End");
    await visibleLast();
    await page.keyboard.press("Shift+ArrowUp");
    const selected = await page
      .locator('#session-list .session-row[aria-pressed="true"]')
      .evaluateAll((nodes) => nodes.map((n) => n.dataset.threadId));
    assert.deepEqual(selected, ids.slice(-2));
    await page.keyboard.press("PageUp");
    await page.keyboard.press("End");
    assert.equal(await focusId(), ids.at(-1));
    assert.equal(
      await page
        .locator('#session-list .session-row[aria-pressed="true"]')
        .count(),
      2,
    );
    assert.equal(new URL(page.url()).searchParams.has("thread"), false);
    const activate = (control) => (touch ? control.tap() : control.click());
    await activate(last.locator(".row-more"));
    await page.locator("#row-menu").waitFor();
    await page.keyboard.press("Escape");
    // scrollIntoView queues a scroll event even though the row has already moved.
    const menuAfterScroll = await last.evaluate(async (entry) => {
      const catalog = document.getElementById("catalog");
      const menu = document.getElementById("row-menu");
      const nextScroll = (action) =>
        new Promise((resolve, reject) => {
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            catalog.removeEventListener("scroll", done);
            reject(new Error(`Catalog did not scroll ${action}`));
          }, 4000);
          catalog.addEventListener("scroll", done, { once: true });
        });
      const top = nextScroll("to the top");
      catalog.scrollTop = 0;
      await top;
      const row = document
        .getElementById(entry.id)
        .querySelector(".session-row");
      const arrival = nextScroll("to the last session");
      row.scrollIntoView({ block: "center" });
      row.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      );
      await arrival;
      const stayed = !menu.hidden;
      const departure = nextScroll("away from the open menu");
      catalog.scrollTop -= 80;
      await departure;
      return { stayed, dismissed: menu.hidden };
    });
    assert.deepEqual(menuAfterScroll, { stayed: true, dismissed: true });
    await page.locator("#query").fill(rows.at(-1).name);
    await page.waitForFunction(
      () =>
        document.querySelectorAll("#session-list .session-row").length === 1,
    );
    await activate(row);
    await page.waitForFunction(
      (name) =>
        document.querySelector("#conversation-title").textContent === name &&
        !document.querySelector("#message").disabled,
      rows.at(-1).name,
    );
    assert.equal(new URL(page.url()).searchParams.get("thread"), ids.at(-1));
    await activate(page.locator("#back"));
    await page.locator("#query").fill("");
    await page.waitForFunction(
      (n) =>
        document.querySelectorAll("#session-list .session-row").length === n,
      rows.length,
    );
    await page.locator("#grouping").selectOption("directory");
    const heading = page.getByRole("button", { name: "/review, 40 sessions" });
    await heading.waitFor({ state: "attached" });
    if (touch && (await page.evaluate(() => CSS.supports("content-visibility", "auto")))) {
      const visibility = await last.locator(":scope > .session-face").evaluate(
        face => getComputedStyle(face).contentVisibility,
      );
      assert.equal(visibility, "visible");
    }
    await activate(heading);
    await page
      .locator('#session-list .group-toggle[aria-expanded="false"]')
      .waitFor();
    await sessions.first().press("End");
    assert(await heading.evaluate((node) => node === document.activeElement));
    const query = page.locator("#query");
    await query.fill("Review");
    await query.evaluate((input) => input.setSelectionRange(0, 0));
    await query.press("End");
    assert(
      await query.evaluate(
        (input) =>
          input === document.activeElement &&
          input.selectionStart === input.value.length,
      ),
    );
    console.log(
      `${touch ? "Touch" : "Desktop"} catalog keeps offscreen sessions reachable`,
    );
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    await checkViewportEdge(browser);
    for (const touch of [false, true]) await check(browser, touch);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
