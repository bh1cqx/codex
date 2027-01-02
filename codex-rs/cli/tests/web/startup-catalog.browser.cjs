const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
const section = "01984de2-8f74-7c91-a3b2-5c5e937cf318";
const empty = { data: [], nextCursor: null };
const longPrompt = "x".repeat(238) + "e\u0301" + "🧶".repeat(200_000);
async function verifyOpeningStatuses(browser) {
  const page = await browser.newPage();
  const pin = { id: ids[1], name: "Pinned", cwd: "/sample", source: "cli", updatedAt: 2,
    section: { id: section }, status: { type: "idle" } };
  const active = { ...pin, id: ids[0], name: "Editing", section: null, status: { type: "active", activeFlags: [] } };
  const saved = { ...active, id: "00000000-0000-4000-8000-000000000003", status: { type: "notLoaded" } };
  const unknown = { ...active, id: "00000000-0000-4000-8000-000000000004", status: { type: "unrecognized" } };
  const failed = { ...active, id: "00000000-0000-4000-8000-000000000005", status: { type: "systemError" } };
  let peer, releaseApp, releaseRecent, releasePins, freshRecent, freshPins;
  const held = new Promise(resolve => { releaseApp = resolve; });
  const recent = { ...empty, data: [active, saved, unknown, failed, pin] };
  const pins = { ...empty, data: [pin] };
  const notify = (threadId, status) => peer.send(JSON.stringify({ method: "thread/status/changed", params: { threadId, status } }));
  const row = id => page.locator('.session-row[data-thread-id="' + id + '"]');
  const badge = id => row(id).locator(".pill");
  const filter = key => page.locator(`#filters [data-filter="${key}"]`);
  const count = (key, value) => expect(filter(key).locator(".count")).toHaveText(String(value));
  async function shows(id, key, label) {
    await expect(badge(id)).toHaveAttribute("data-status", key);
    await expect(badge(id)).toBeVisible();
    await expect(badge(id)).toHaveText(label);
  }
  try {
    await fixture(ids, request => {
      const { method, id, params } = request;
      peer = request.peer;
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.181.0", webCatalogBoot: true });
      else if (method === "thread/list" && !params.archived && params.sourceKinds?.includes("interactive") && !params.includedThreadIds && !params.ancestorThreadId) {
        if (id === "web-boot-catalog-0") releaseRecent = () => reply(recent);
        else if (id === "web-boot-catalog-1") releasePins = () => reply(pins);
        else if (params.sectionId) freshPins = () => reply(pins);
        else freshRecent = () => reply({ ...recent, data: [active, saved, failed] });
      } else return false;
      return true;
    })(page);
    await page.route("**/app.js", async route => { await held; await route.fallback(); });
    await page.goto(origin + "/#token=fixture", { waitUntil: "commit" });
    await count("all", "…");
    await count("working", "…");
    await filter("working").click();
    await expect(filter("working")).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => Boolean(releaseRecent)).toBe(true);
    releaseRecent();
    await shows(active.id, "working", "Working");
    await expect(page.locator("#session-list .session-row")).toHaveCount(1);
    await filter("all").click();
    await shows(saved.id, "saved", "Saved");
    await shows(failed.id, "error", "Error");
    await expect(badge(unknown.id)).toHaveAttribute("data-status", "unknown");
    await expect(badge(unknown.id)).toBeHidden();
    await expect(row(pin.id)).toHaveCount(0);
    await count("all", 4);
    await count("working", 1);
    await count("attention", 1);
    await count("idle", 0);
    await count("saved", 1);
    const activity = page.locator('#session-activity [data-scope="working"]');
    await expect(activity.locator(".count")).toHaveText("1");
    await expect(activity).toBeDisabled();
    await filter("working").click();
    await expect(filter("working")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#session-list .session-row")).toHaveCount(1);
    notify(active.id, { type: "idle" });
    await expect(page.locator("#session-list .session-row")).toHaveCount(0);
    await count("working", 0);
    await count("idle", 1);
    await filter("idle").click();
    await shows(active.id, "idle", "Idle");
    notify(pin.id, { type: "active", activeFlags: ["waitingOnApproval", "waitingOnUserInput"] });
    releasePins();
    await count("all", 5);
    await count("attention", 2);
    await expect(row(pin.id)).toHaveCount(0);
    await filter("all").click();
    await shows(pin.id, "approval", "Approval");
    await expect(row(pin.id)).toHaveAttribute("data-attention", "approval");
    await shows(active.id, "idle", "Idle");
    notify(pin.id, { type: "active", activeFlags: ["waitingOnUserInput"] });
    await shows(pin.id, "input", "Needs input");
    await expect(row(pin.id)).toHaveAttribute("data-attention", "input");

    const search = page.locator("#query");
    const early = page.locator("#session-list[data-boot-rows] .session-row");
    await search.fill("aPpRoVal");
    await expect(early).toHaveCount(0);
    await expect(page.locator("#list-empty")).toHaveText("No matches yet. Loading sessions…");
    notify(active.id, { type: "active", activeFlags: ["waitingOnApproval"] });
    await expect(early).toHaveCount(1);
    await shows(active.id, "approval", "Approval");
    await search.evaluate(() => {
      const frame = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = callback => {
        window.finishStatusFrame = () => {
          window.requestAnimationFrame = frame;
          frame(callback);
        };
        return 1;
      };
    });
    notify(active.id, { type: "idle" });
    notify(pin.id, { type: "active", activeFlags: ["waitingOnApproval"] });
    await expect(badge(active.id)).toHaveAttribute("data-status", "idle");
    await search.press("Enter");
    assert(!new URL(page.url()).searchParams.has("thread"));
    await expect(early).toHaveAttribute("data-thread-id", pin.id);
    await search.evaluate(() => window.finishStatusFrame());
    await page.getByRole("button", { name: "Clear search" }).click();
    await expect(search).toBeFocused();
    await expect(early).toHaveCount(5);
    await search.evaluate(field => {
      field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      field.value = "pINNed";
      field.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
    });
    await expect(early).toHaveCount(5);
    await search.dispatchEvent("compositionend");
    await expect(early).toHaveCount(1);
    await expect(early).toHaveAttribute("data-thread-id", pin.id);
    await search.fill("");
    notify(pin.id, { type: "active", activeFlags: ["waitingOnUserInput"] });
    notify(active.id, { type: "idle" });
    await shows(active.id, "idle", "Idle");

    await filter("attention").click();
    await expect(early).toHaveCount(2);
    releaseApp();
    await expect.poll(() => Boolean(freshRecent && freshPins)).toBe(true);
    await expect(activity).toBeEnabled();
    await expect(page.locator("#session-list")).toHaveAttribute("data-boot-rows", "");
    await filter("saved").click();
    await expect(filter("saved")).toHaveAttribute("aria-pressed", "true");
    await expect(early).toHaveCount(1);
    await shows(saved.id, "saved", "Saved");
    await filter("all").click();
    notify(active.id, { type: "notLoaded" });
    await shows(active.id, "saved", "Saved");
    const retained = await badge(active.id).elementHandle();
    freshPins(); freshRecent();
    await expect(page.locator("#session-list")).not.toHaveAttribute("data-boot-rows", "");
    await shows(pin.id, "input", "Needs input");
    await expect(row(pin.id)).toHaveAttribute("data-attention", "input");
    notify(pin.id, { type: "idle" });
    await shows(pin.id, "idle", "Idle");
    await expect(row(pin.id)).not.toHaveAttribute("data-attention");
    await shows(active.id, "saved", "Saved");
    assert(await badge(active.id).evaluate((node, opening) => node === opening, retained));
    await retained.dispose();
  } finally { releaseApp(); await page.close(); }
}

async function verify(browser, mode) {
  const accountChange = mode === "account";
  const delayed = mode.startsWith("delayed ");
  let finishPage, checkedOpens = 0;
  const touch = mode === "touch handoff";
  const receipts = mode === "read receipts";
  const liveStatus = mode === "live status";
  const newlyRecent = "00000000-0000-4000-8000-000000000004";
  const invalidReceipt = mode === "malformed receipt" || mode === "receipt request";
  const unread = { revision: "unread", firstUnread: { type: "threadStart" } };
  const read = { revision: "read", firstUnread: null };
  const page = await browser.newPage(touch ? { hasTouch: true, isMobile: true, viewport: { width: 415, height: 760 } } : {});
  let releaseApp, gotReads, peer, generation = 0, initialized = 0, opening, finishSnippet;
  const checkExcerpt = mode === "long" || mode === "failed excerpt";
  let initializationNotices = 0;
  const combined = ["combined", "unavailable", "slow module", "empty opening", "withdraw title"].includes(mode);
  const activate = combined || ["activate", "legacy", "back before opening", "logout before opening"].includes(mode);
  const held = new Promise(resolve => { releaseApp = resolve; });
  const reads = new Promise(resolve => { gotReads = resolve; });
  const first = new Set(), fresh = new Set(), resumed = [];
  try {
    if (mode === "middle click") await page.addInitScript(() => {
      window.openedSessionTabs = [];
      window.open = (...args) => { window.openedSessionTabs.push(args); return null; };
    });
    if (mode === "focus") await page.addInitScript(() => {
      const parse = JSON.parse;
      window.recentPageParses = 0;
      JSON.parse = function(text, ...args) {
        const value = parse(text, ...args);
        if (value?.id === "web-boot-catalog-0" && value.result?.data) window.recentPageParses++;
        return value;
      };
    });
    if (mode === "fallback")
      await page.addInitScript(() => Object.defineProperty(Intl, "Segmenter", { value: undefined }));
    await fixture(ids, msg => {
      const { method, params, id } = msg;
      peer = msg.peer;
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") {
        initialized++;
        reply({ userAgent: "codex/0.181.0", webCatalogBoot: true, webSavedOpening: true, webBootResume: mode !== "legacy", webSavedOpeningResume: combined });
        return true;
      }
      if (mode.startsWith("delayed selection") && method === "web/catalogViews/owner") {
        reply({ owner: (generation ? "b" : "a").repeat(64), accountPrincipal: true });
        return true;
      }
      if (delayed && method === "web/session/opening") {
        assert.equal(params.threadId, ids[0]);
        checkedOpens++;
        if (mode === "delayed unavailable")
          peer.send(JSON.stringify({ id, error: { code: -32000, message: "Saved session unavailable" } }));
        else reply({ threadId: ids[0], message: null });
        return true;
      }
      if (checkExcerpt && method === "thread/turns/list" && params.threadId === ids[0]) {
        finishSnippet = () => mode === "failed excerpt"
          ? peer.send(JSON.stringify({ id, error: { code: -32000, message: "Preview unavailable" } }))
          : reply(empty);
        return true;
      }
      if (method === "web/session/opening" && id === "web-boot-opening") {
        assert.equal(params.threadId, ids[1]);
        assert.equal(params.preview, true);
        assert.equal(params.resumeId, combined ? "web-boot-resume" : undefined);
        opening = () => {
          if (mode === "unavailable") {
            msg.peer.send(JSON.stringify({ id, error: { code: -32000, message: "Session unavailable" } }));
            return;
          }
          reply({ threadId: ids[1], message: mode === "empty opening" ? null : "Pinned reply" });
          if (combined) {
            resumed.push(params.threadId);
            const thread = { id: params.threadId, name: "Pinned", cwd: "/work", status: { type: "idle" },
              historyMode: "paginated", canAcceptDirectInput: true };
            msg.peer.send(JSON.stringify({ id: params.resumeId, result: { thread, initialTurnsPage: empty } }));
          }
        };
        if (mode === "activate") opening();
        return true;
      }
      if (method === "web/session/opening" && mode === "logout before opening") {
        peer.send(JSON.stringify({ id, error: { code: -32000, message: "Session unavailable" } }));
        return true;
      }
      if (method === "thread/resume") resumed.push(params.threadId);
      let key = method, result;
      if (method === "thread/list" && !params.includedThreadIds && !params.ancestorThreadId &&
          params.sourceKinds.includes("interactive")) {
        assert.equal(params.currentAccountOnly, true);
        if (params.cursor === "next-recent") {
          finishPage = () => reply(empty);
          return true;
        }
        key = params.sectionId ? "pins" : "recent";
        const row = (n, pinned) => ({ id: ids[n], name: generation ? "New account" : n ? "Pinned" : "Recent",
          updatedAt: 100 - n, cwd: "/work", source: "cli", status: { type: "idle" },
          historyMode: mode === "failed excerpt" ? "legacy" : "paginated",
          ...(mode === "long" && !n && { name: null, preview: longPrompt }),
          ...(mode === "failed excerpt" && !n && { preview: "Saved first message" }),
          ...(pinned && { section: { id: section } }) });
        if (params.cursor === "next-pins") {
          reply({ ...empty, readStates: {}, data: [{ ...row(1, true), id: "00000000-0000-4000-8000-000000000003" }] });
          return true;
        }
        const recent = row(0);
        if (liveStatus && !String(id).startsWith("web-boot-catalog-")) recent.id = newlyRecent;
        const data = key === "pins" ? generation ? [] : [row(1, true)] : [recent];
        if (receipts && id === "web-boot-catalog-0")
          peer.send(JSON.stringify({ method: "thread/readState/changed", params: { threadId: ids[1], readState: unread } }));
        result = { ...empty, data, readStates: receipts ? { [ids[0]]: unread, [ids[1]]: read } : {} };
        if (delayed && String(id).startsWith("web-boot-catalog-")) {
          if (key === "recent") result.data = [...data, row(1, true)];
          result.nextCursor = key === "pins" ? "next-pins" : "next-recent";
        }
      } else if (method === "thread/loaded/list") result = empty;
      else if (method === "web/scheduledWakes") result = { wakes: {} };
      else return false;
      (String(id).startsWith("web-boot-catalog-") ? first : fresh).add(key);
      if (mode.startsWith("partial ") && id === "web-boot-catalog-2") finishPage = () => reply(result);
      else reply(result);
      if (first.size === 4) gotReads();
      return true;
    }, origin, method => { if (method === "initialized") initializationNotices++; })(page);
    await page.route("**/app.js", async route => { await held; await route.fallback(); });
    await page.goto(origin + "/#token=fixture", { waitUntil: "commit" });
    await Promise.race([reads, page.waitForTimeout(5000).then(() => { throw Error("Expected startup catalog reads"); })]);
    const early = page.locator("#session-list[data-boot-rows] .session-row");
    await expect.poll(() => early.evaluateAll(nodes => nodes.map(n => n.dataset.threadId))).toEqual([ids[1], ids[0]]);
    const firstButton = early.first();
    if (mode === "opening search") {
      const query = page.locator("#query");
      await page.keyboard.press("/");
      await expect(query).toBeFocused();
      await expect(query).toHaveValue("");
      await query.press("ArrowUp");
      await expect(early.last()).toBeFocused();
      await page.keyboard.press("ArrowUp");
      await expect(firstButton).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(early.last()).toBeFocused();
      await page.keyboard.press("/");
      await expect(query).toBeFocused();
      await query.fill("RecEnt");
      await expect(early).toHaveCount(1);
      await expect(early).toHaveAttribute("data-thread-id", ids[0]);
      await query.press("Shift+ArrowDown");
      await expect(query).toBeFocused();
      await query.press("ArrowDown");
      await expect(early).toBeFocused();
      await page.keyboard.press("/");
      await query.press("Escape");
      await expect(query).toHaveValue("");
      await expect(early).toHaveCount(2);
      await query.fill("[missing]");
      await expect(early).toHaveCount(0);
      await expect(page.locator("#list-empty")).toBeVisible();
      await query.press("Enter");
      assert(!new URL(page.url()).searchParams.has("thread"));
      releaseApp();
      await expect(page.locator("#session-list")).not.toHaveAttribute("data-boot-rows", "");
      await expect(page.locator("#connection")).toHaveAttribute("data-state", "connected");
      await expect(query).toHaveValue("[missing]");
      await expect(page.locator("#session-list .session-row")).toHaveCount(0);
      await query.fill("");
      await expect(page.locator("#session-list .session-row")).toHaveCount(2);
      assert.equal(fresh.size, 0);
      assert.deepEqual(resumed, []);
      return;
    }
    if (mode === "middle click") {
      const expected = [[origin + "/?thread=" + ids[1] + "&view=session#token=fixture", "_blank", "noopener,noreferrer"]];
      await firstButton.click({ button: "middle" });
      assert.deepEqual(await page.evaluate(() => window.openedSessionTabs), expected);
      assert.equal(new URL(page.url()).search, "");
      assert.deepEqual(resumed, []);
      releaseApp();
      const claimed = page.locator(`#session-entry-${ids[1]} .session-row`);
      await claimed.click({ button: "middle" });
      assert.deepEqual(await page.evaluate(() => window.openedSessionTabs), [...expected, ...expected]);
      return;
    }
    const openingLine = checkExcerpt && await early.last().locator(".opening-excerpt .user").elementHandle();
    assert.equal(await firstButton.locator(".row-title").innerText(), "Pinned");
    const openingButton = mode === "focus" && await firstButton.elementHandle();
    if (liveStatus) {
      await firstButton.focus();
      peer.send(JSON.stringify({ method: "thread/status/changed",
        params: { threadId: newlyRecent, status: { type: "active", activeFlags: [] } } }));
      peer.send(JSON.stringify({ method: "thread/status/changed",
        params: { threadId: newlyRecent, status: { type: "idle" } } }));
    }
    if (receipts) {
      await firstButton.focus();
      peer.send(JSON.stringify({ method: "thread/readState/changed", params: { threadId: ids[0], readState: read } }));
    }
    const titlePoints = mode === "focus" && await early.evaluateAll(nodes => nodes.map(node => {
      const rect = node.querySelector(".row-title > bdi").getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      const edge = node.getBoundingClientRect();
      return { id: node.dataset.threadId, x, y,
        titleHit: node.contains(document.elementFromPoint(x, y)),
        gutterHit: node.contains(document.elementFromPoint(edge.left + 12, edge.top + edge.height / 2)) };
    }));
    if (titlePoints) {
      assert.deepEqual(await page.locator("#session-list > .group-row .group-label").allTextContents(), ["Pinned", "Recent"]);
      assert(titlePoints.every(point => point.titleHit && !point.gutterHit));
    }
    if (delayed) {
      const row = early.last();
      await row.focus();
      releaseApp();
      await expect.poll(() => Boolean(finishPage)).toBe(true);
      await expect(row).toBeFocused();
      if (mode.startsWith("delayed selection")) {
        const pin = early.first(), toggle = page.locator("#select-sessions");
        await toggle.click();
        await expect(toggle).toHaveAttribute("aria-pressed", "true");
        await row.click();
        await expect(row).toHaveAttribute("aria-pressed", "true");
        await expect(page.locator("#session-selection-count")).toHaveText("1 selected");
        if (mode === "delayed selection account") {
          generation++;
          peer.send(JSON.stringify({ method: "account/updated", params: { reason: "logout" } }));
          await expect(early).toHaveCount(0);
          finishPage();
          const next = page.locator(`#session-entry-${ids[0]} .session-row`);
          await expect(next).toContainText("New account");
          await expect(next).toHaveAttribute("aria-pressed", "false");
          await expect(toggle).toHaveAttribute("aria-pressed", "false");
          assert.deepEqual(resumed, []);
          return;
        }
        await pin.press("Space");
        await expect(page.locator("#session-selection-count")).toHaveText("2 selected");
        await expect(page.locator("#selection-actions")).toHaveAttribute("aria-disabled", "true");
        await toggle.click();
        await row.click({ modifiers: ["Control"] });
        await expect(row).toHaveAttribute("aria-pressed", "true");
        await pin.click({ modifiers: ["Shift"] });
        await expect(page.locator("#session-selection-count")).toHaveText("2 selected");
        await row.click({ modifiers: ["Meta"] });
        await expect(row).toHaveAttribute("aria-pressed", "false");
        await row.click({ modifiers: ["Alt"] });
        await expect(pin).toHaveAttribute("aria-pressed", "true");
        finishPage();
        await expect(page.locator("#session-list:not([data-boot-rows]) .session-row")).toHaveCount(3);
        await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
        await expect(page.locator(`#session-entry-${ids[1]} .session-row`)).toHaveAttribute("aria-pressed", "true");
        await expect(page.locator("#selection-actions")).not.toHaveAttribute("aria-disabled", "true");
        assert.deepEqual(resumed, []);
        assert.equal(checkedOpens, 0);
        assert(!new URL(page.url()).searchParams.has("thread"));
      } else if (["delayed click", "delayed enter", "delayed unavailable"].includes(mode)) {
        if (mode === "delayed click") await row.click();
        else await row.press("Enter");
        if (mode === "delayed unavailable") {
          await expect(page.locator("#notice")).toContainText("Saved session unavailable");
          assert.deepEqual(resumed, []);
        } else {
          await expect.poll(() => resumed).toEqual([ids[0]]);
          await expect(page.locator("#message")).toBeEditable();
        }
        assert.equal(checkedOpens, 1);
        finishPage();
      } else {
        const stale = await row.elementHandle();
        if (mode === "delayed account") {
          generation++;
          peer.send(JSON.stringify({ method: "account/updated", params: { reason: "logout" } }));
        } else if (mode === "delayed filter") await page.locator("#query").fill("Pinned");
        else await page.evaluate(() => history.pushState({}, "", "?open=another"));
        await expect(early).toHaveCount(0);
        await stale.evaluate(button => button.click());
        finishPage();
        await page.locator("#session-list:not([data-boot-rows]) .session-row").first().waitFor();
        assert.deepEqual(resumed, []);
        assert(!new URL(page.url()).searchParams.has("thread"));
        await stale.dispose();
      }
      return;
    }
    const space = mode.startsWith("space ") || mode === "partial space";
    if (mode === "press handoff" || mode === "partial press" || space || touch) {
      const bounds = await early.last().locator(".row-title > bdi").boundingBox();
      const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
      const session = touch && await page.context().newCDPSession(page);
      if (touch) {
        await page.evaluate(() => window.addEventListener("click", event => {
          if (event.isTrusted && event.detail) window.retargetedClick = event;
        }, true));
        await session.send("Input.dispatchTouchEvent", {type: "touchStart", touchPoints: [{x, y, id: 1}]});
      } else if (space) {
        await early.last().focus();
        await page.keyboard.down("Space");
      } else {
        await page.mouse.move(x, y);
        await page.mouse.down();
      }
      releaseApp();
      const full = page.locator(`#session-entry-${ids[0]} .session-row`);
      await expect(full).toBeVisible();
      if (mode.startsWith("space ")) {
        await page.locator("#session-list").evaluate(list => { list.style.minHeight = "200vh"; });
        const catalog = page.locator("#catalog");
        if (mode === "space wheel") {
          const before = await catalog.evaluate(node => node.scrollTop);
          await page.mouse.move(x, y);
          await page.mouse.wheel(0, 48);
          await expect.poll(() => catalog.evaluate(node => node.scrollTop)).toBeGreaterThan(before);
        } else await catalog.evaluate(node => new Promise(resolve => {
          node.addEventListener("scroll", resolve, { once: true });
          node.scrollBy(0, 48);
        }));
        await expect(full).toBeFocused();
      }
      if (touch) {
        await session.send("Input.dispatchTouchEvent", {type: "touchEnd", touchPoints: []});
        await expect.poll(() => page.evaluate(() => window.retargetedClick?.defaultPrevented)).toBe(true);
      } else if (space) await page.keyboard.up("Space");
      else await page.mouse.up();
      if (mode === "space wheel") {
        assert(!new URL(page.url()).searchParams.has("thread"));
        assert.deepEqual(resumed, []);
        return;
      }
      await expect.poll(() => resumed).toEqual([ids[0]]);
      assert.equal(new URL(page.url()).searchParams.get("thread"), ids[0]);
      finishPage?.();
      return;
    }
    if (mode === "focus") {
      await firstButton.focus();
      await firstButton.evaluate(button => {
        window.openingFocusLosses = 0;
        button.addEventListener("blur", () => window.openingFocusLosses++);
      });
    }
    if (mode === "long") {
      const title = early.last().locator(".row-title"), short = "x".repeat(238) + "…";
      assert.equal(await title.innerText(), short);
      assert.equal(await title.getAttribute("title"), short);
      await title.hover();
      assert.equal(await title.evaluate(el => el.title.length), longPrompt.length);
      await page.evaluate(id => {
        const watch = new MutationObserver(() => {
          const row = document.getElementById(`session-entry-${id}`);
          if (!row) return;
          window.reservedOpeningExcerpt = !!row.querySelector(".snippet.opening-excerpt");
          watch.disconnect();
        });
        watch.observe(document.getElementById("session-list"), {childList: true, subtree: true});
      }, ids[0]);
    }
    if (mode === "fallback") {
      const texts = ["Ж", "م", "กิ", "🙂", "👩‍🔧", "🇹🇭", "e\u0301"];
      const prefixes = await page.evaluate(units => units.map(unit =>
        ccxBoot.catalogLabel(unit.repeat(400))), texts);
      assert.deepEqual(prefixes, texts.map(unit => unit.repeat(Math.floor(239 / unit.length)) + "…"));
    }
    if (activate) {
      if (mode === "activate") {
        const query = page.locator("#query");
        await query.fill("PINNED");
        await expect(early).toHaveCount(1);
        await query.dispatchEvent("keydown", { key: "Enter", repeat: true });
        await query.dispatchEvent("keydown", { key: "Enter", isComposing: true });
        assert(!new URL(page.url()).searchParams.has("thread"));
        await query.press("Enter");
      } else await firstButton.press("Enter");
      assert.equal(new URL(page.url()).searchParams.get("thread"), ids[1]);
      assert.equal(await early.count(), 0);
      if (combined) {
        await expect.poll(() => Boolean(opening)).toBe(true);
        await expect(page.locator("#conversation-empty")).toHaveText("Opening conversation…");
        const heading = page.locator("#conversation-title");
        await expect(heading).not.toHaveText("Pinned");
        await expect(page.locator("#message")).toBeDisabled();
        assert.deepEqual(resumed, []);
        assert.equal(initializationNotices, 0);
        if (mode === "slow module" || mode === "empty opening" || mode === "withdraw title") {
          opening();
          await expect(heading).toHaveText("Pinned");
          if (mode === "empty opening") await expect(page.locator("#opening-message")).toBeHidden();
          else await expect(page.locator("#opening-message")).toHaveText("Pinned reply");
          peer.send(JSON.stringify({ method: "thread/name/updated", params: { threadId: ids[1], threadName: "Renamed session" } }));
          await expect(heading).toHaveText("Renamed session");
          if (mode === "withdraw title") {
            peer.send(JSON.stringify({ method: "account/updated", params: { reason: "logout" } }));
            await expect(page.locator("#conversation")).toBeHidden();
            await expect(heading).not.toHaveText("Renamed session");
            return;
          }
          await expect(page.locator("#message")).toBeDisabled();
        } else {
          releaseApp();
          await expect(page.locator("#connection")).toHaveAttribute("data-state", "connected");
          opening();
        }
      } else if (mode === "activate") {
        await expect.poll(() => resumed).toEqual([ids[1]]);
        await expect(page.locator("#opening-message")).toHaveText("Pinned reply");
        await expect(page.locator("#conversation-title")).toHaveText("Pinned");
      } else if (mode === "legacy") {
        assert.equal(opening, undefined);
      } else {
        await expect.poll(() => Boolean(opening)).toBe(true);
        if (mode === "back before opening") await page.goBack({ waitUntil: "commit" });
        else peer.send(JSON.stringify({ method: "account/updated", params: { reason: "logout" } }));
        opening();
        await expect(page.locator("#opening-message")).toBeHidden();
        await expect(page.locator("#conversation-title")).not.toHaveText("Pinned");
      }
    }
    if (invalidReceipt) {
      peer.send(JSON.stringify({ method: "thread/readState/changed",
        ...(mode === "receipt request" && { id: "unexpected-receipt" }),
        params: { threadId: ids[0], readState: mode === "receipt request" ? read : { revision: "new" } },
      }));
      await early.first().waitFor({ state: "detached" });
    }
    if (accountChange) {
      const stale = await firstButton.elementHandle();
      generation++;
      peer.send(JSON.stringify({ method: "account/updated", params: { reason: "logout" } }));
      await early.first().waitFor({ state: "detached" });
      await stale.evaluate(button => button.click());
      assert.equal(new URL(page.url()).searchParams.has("thread"), false);
      await stale.dispose();
    }
    releaseApp();
    if (mode === "back before opening" || mode === "logout before opening" || mode === "unavailable") {
      if (mode === "back before opening")
        await page.locator("#session-list:not([data-boot-rows]) .session-row").first().waitFor();
      else
        await expect(page.getByText(/Session unavailable/i).first()).toBeVisible();
      assert.deepEqual(resumed, []);
      await expect(page.locator("#opening-message")).toBeHidden();
      return;
    }
    if (activate) {
      await expect.poll(() => resumed).toEqual([ids[1]]);
      await page.waitForFunction(() => {
        const box = document.getElementById("message");
        return box?.getClientRects().length && !box.disabled && !box.readOnly;
      });
      assert.deepEqual(resumed, [ids[1]]);
      assert.equal(initialized, mode === "legacy" ? 2 : 1);
      assert.equal(new URL(page.url()).searchParams.get("thread"), ids[1]);
      await page.goBack();
      await page.locator("#session-list:not([data-boot-rows]) .session-row").first().waitFor();
      assert.equal(new URL(page.url()).searchParams.has("thread"), false);
      assert.equal(new URL(page.url()).hash, "");
      return;
    }
    const rows = page.locator("#session-list:not([data-boot-rows]) .session-row");
    await rows.getByText(accountChange ? "New account" : "Pinned", { exact: true }).waitFor();
    if (mode === "focus") assert.equal(await page.evaluate(() => window.recentPageParses), 1);
    assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(n => n.dataset.threadId)),
      accountChange ? [ids[0]] : [ids[1], liveStatus ? newlyRecent : ids[0]]);
    assert.equal(fresh.size, accountChange || invalidReceipt || liveStatus ? 4 : 0);
    if (liveStatus) await expect(rows.first()).toBeFocused();
    if (receipts) {
      await expect(rows.first()).toBeFocused();
      await expect(rows.first().locator(".unread-dot")).toHaveCount(1);
      await expect(rows.last().locator(".unread-dot")).toHaveCount(0);
      await page.locator('[data-filter="unread"]').click();
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toHaveAttribute("data-thread-id", ids[1]);
    }
    if (mode === "long") {
      assert.equal(await rows.last().locator(".row-title > bdi").innerText(), "x".repeat(238) + "…");
      const title = rows.last().locator(".row-title");
      assert.equal(await title.evaluate(el => el.title.length), longPrompt.length);
      await rows.first().locator(".row-title").hover();
      assert.equal(await title.getAttribute("title"), "x".repeat(238) + "…");
      assert(await page.evaluate(() => window.reservedOpeningExcerpt));
    }
    if (checkExcerpt) {
      const placeholder = rows.last().locator(".opening-excerpt");
      await expect(placeholder).toHaveCount(1);
      assert(await placeholder.locator(".user").evaluate((line, opening) => line === opening, openingLine));
      await expect.poll(() => Boolean(finishSnippet)).toBe(true);
      finishSnippet();
      await expect(placeholder).toHaveCount(0);
      await expect(rows.last().locator(".empty-snippet")).toHaveCount(1);
    }
    if (titlePoints) {
      assert(await rows.first().evaluate((node, opening) => node === opening, openingButton));
      assert.equal(await page.evaluate(() => window.openingFocusLosses), 0);
      assert.equal(await rows.first().evaluate(n => n === document.activeElement), true);
      assert(await page.evaluate(points => points.every(({ x, y, id }) =>
        document.elementFromPoint(x, y)?.closest(".session-row")?.dataset.threadId === id), titlePoints));
    }
  } finally {
    releaseApp();
    await page.close();
  }
}
async function compressedCatalogOrder(browser) {
  const { gzipSync } = require("node:zlib");
  const page = await browser.newPage();
  let peer;
  const preview = "Long catalog title 👋🏽 ".repeat(2000);
  const packed = id => {
    const result = JSON.stringify({ data: [{ id: ids[0], preview }], nextCursor: null });
    return JSON.stringify({ id, result: { decodedBytes: Buffer.byteLength(result), webCatalogGzip: gzipSync(result).toString("base64") } });
  };
  try {
    const secureOrigin = origin.replace("http:", "https:");
    await fixture(ids, () => false)(page);
    await page.goto(origin);
    assert.equal(await page.evaluate(() => ccxBoot.handshake.params.webCatalogGzip), undefined);
    await fixture(ids, request => { peer = request.peer; return false; }, secureOrigin)(page);
    await page.goto(secureOrigin);
    assert.equal(await page.evaluate(() => ccxBoot.handshake.params.webCatalogGzip), true);
    await page.evaluate(() => {
      window.catalogFixture = ccxBoot.takeSocket("fixture");
      const peer = window.catalogFixture;
      return new Promise(resolve => {
        peer.addEventListener("open", () => {
          peer.send(JSON.stringify({ id: "handshake", method: "thread/loaded/list", params: {} }));
          resolve();
        }, { once: true });
      });
    });
    const capture = () => page.evaluate(() => {
      const native = window.DecompressionStream;
      const held = new Promise(resolve => { window.releaseCatalogPage = resolve; });
      window.catalogInflating = false;
      window.DecompressionStream = class {
        constructor(format) {
          const codec = new native(format);
          return { writable: codec.writable, readable: codec.readable.pipeThrough(new TransformStream({
            async transform(bytes, controller) { window.catalogInflating = true; await held; controller.enqueue(bytes); },
          })) };
        }
      };
      window.catalogMessages = [];
      window.catalogFixture.addEventListener("message", event => {
        const wire = JSON.parse(event.data);
        window.catalogMessages.push([wire.id ?? wire.method, wire.result?.data?.[0]?.preview ?? null,
          event.catalogMessage?.result.data[0].preview ?? null]);
      });
    });
    await expect.poll(() => Boolean(peer)).toBe(true);
    await capture();
    peer.send(packed("page-2"));
    await page.waitForFunction(() => window.catalogInflating);
    peer.send(JSON.stringify({ method: "thread/deleted", params: { threadId: ids[0] } }));
    peer.send(packed("page-1"));
    peer.send(JSON.stringify({ method: "account/updated", params: {} }));
    await page.evaluate(() => window.releaseCatalogPage());
    await expect.poll(() => page.evaluate(() => window.catalogMessages)).toEqual([
      ["page-2", preview, preview], ["thread/deleted", null, null],
      ["page-1", preview, preview], ["account/updated", null, null],
    ]);
    await capture();
    peer.send(packed("disconnected"));
    await page.waitForFunction(() => window.catalogInflating);
    await page.evaluate(() => { window.catalogFixture.close(); window.releaseCatalogPage(); });
    await page.waitForFunction(() => window.catalogFixture.readyState === WebSocket.CLOSED);
    assert.deepEqual(await page.evaluate(() => window.catalogMessages), []);
  } finally { await page.close(); }
}

async function verifyReconnectFocus(browser, moveFocus) {
  const page = await browser.newPage();
  let firstSocket, reconnect;
  const recent = {id: ids[0], name: "Recent session", source: "cli", cwd: "/work",
    historyMode: "paginated", status: {type: "idle"}, updatedAt: 99};
  try {
    await fixture([], ({peer, id, method, params}) => {
      const reply = result => peer.send(JSON.stringify({id, result}));
      if (method === "initialize") {
        const start = () => reply({userAgent: "codex/0.181.0"});
        if (firstSocket) reconnect = start;
        else { firstSocket = peer; start(); }
      } else if (method === "thread/list" && params.sectionId) {
        if (peer !== firstSocket) reply(empty);
      } else if (method === "thread/list" && params.sortKey === "recency_at") {
        reply({...empty, data: [recent]});
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=fixture");
    const row = page.locator(`#session-entry-${recent.id} .session-row`), query = page.locator("#query");
    await row.focus();
    await firstSocket.close({code: 1000});
    await expect(row).toHaveCount(0);
    if (moveFocus) await query.focus();
    await expect.poll(() => Boolean(reconnect)).toBe(true);
    reconnect();
    await expect(row).toBeVisible();
    await expect(moveFocus ? query : row).toBeFocused();
  } finally {
    await page.close();
  }
}

async function adoptPushedPages(browser, { early, click, press, losePins, changeAccount, regular, legacy, holdFrame, unorderedPins, emptyPins } = {}) {
  const page = await browser.newPage();
  const listing = [];
  let initialize, peer, releaseApp, pinsRequested = 0, newAccount = false;
  const held = new Promise(resolve => { releaseApp = resolve; });
  const receivedInit = new Promise(resolve => { initialize = resolve; });
  const row = (id, name, pinned) => ({ id, name, cwd: "/work", source: "cli", updatedAt: 99,
    historyMode: "paginated", status: { type: "idle" }, ...(pinned && { section: { id: section } }) });
  const recent = row(ids[0], "Recent session", unorderedPins), pin = row(ids[1], "First pin", true);
  const unpinned = row("00000000-0000-4000-8000-000000000003", "Ordinary session");
  const recentPage = unorderedPins === true ? [recent, unpinned] : [recent];
  const pushed = (index, data) => peer.send(JSON.stringify({ id: "web-boot-catalog-" + index,
    result: { data, nextCursor: null, readStates: {} } }));
  try {
    if (losePins) {
      await page.clock.install();
      await page.addInitScript(() => {
        AbortSignal.timeout = ms => {
          const timer = new AbortController();
          setTimeout(() => timer.abort(new DOMException("Read expired", "TimeoutError")), ms);
          return timer.signal;
        };
      });
    }
    await fixture(ids, msg => {
      const { id, method, params } = msg;
      peer = msg.peer;
      const respond = data => peer.send(JSON.stringify({ id, result: { ...empty, readStates: {}, data } }));
      if (method === "initialize") {
        assert.equal(params.webCatalogPages, true);
        initialize(() => {
          peer.send(JSON.stringify({ id, result: { userAgent: legacy ? "codex/0.179.0" : "codex/0.181.0", webCatalogBoot: !regular,
            webCatalogPages: !regular, webSavedOpening: true, webBootResume: true, webSavedOpeningResume: true } }));
          if (early && holdFrame) pushed(1, []);
          if (!regular) pushed(0, recentPage);
        });
        return true;
      }
      if (method === "thread/list" && ["recency_at", "section_position"].includes(params.sortKey) &&
          !params.includedThreadIds && !params.ancestorThreadId) {
        listing.push(params);
        if (params.sectionId && ++pinsRequested === 1 && regular) return true;
        if (legacy && !params.sourceKinds.length) {
          respond([]);
          return true;
        }
        respond(newAccount ? (params.sectionId ? [] : [row(ids[1], "Other account")]) :
          params.sectionId ? [pin] : recentPage);
        return true;
      }
      if (method === "web/session/opening" && params.resumeId) {
        assert.equal(params.threadId, ids[0]);
        peer.send(JSON.stringify({ id, result: { threadId: ids[0], message: "" } }));
        peer.send(JSON.stringify({ id: params.resumeId, result: { thread: recent, initialTurnsPage: empty } }));
        return true;
      }
      return false;
    })(page);
    if (early) await page.route("**/app.js", async route => { await held; await route.fallback(); });
    await page.goto(origin + "/#token=fixture", { waitUntil: early ? "commit" : "load" });
    if (holdFrame) {
      await page.evaluate(async () => {
        await new Promise(requestAnimationFrame);
        window.requestAnimationFrame = () => 1;
      });
    }
    (await receivedInit)();
    const rows = page.locator("#session-list .session-row");
    const first = rows.filter({ hasText: recent.name });
    if (unorderedPins) {
      if (unorderedPins === "failed") {
        await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
        assert.equal(await rows.count(), 0);
        peer.send(JSON.stringify({ id: "web-boot-catalog-1", error: { code: -32000, message: "Pin order unavailable" } }));
        await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
        assert.equal(await rows.count(), 0);
        return;
      }
      await expect.poll(() => rows.evaluateAll(nodes => nodes.map(n => n.dataset.threadId))).toEqual([unpinned.id]);
      const ordinary = rows.filter({ hasText: unpinned.name });
      await ordinary.focus();
      pushed(1, [pin, recent]);
      await expect.poll(() => rows.evaluateAll(nodes => nodes.map(n => n.dataset.threadId))).toEqual([ids[1], ids[0], unpinned.id]);
      await expect(ordinary).toBeFocused();
      return;
    }
    await first.waitFor();
    assert.equal(await rows.count(), 1);
    assert.equal(await page.locator("#session-list > .group-row").count(), 0);
    if (holdFrame) {
      assert.equal(await first.evaluate(button => Boolean(button.closest("[data-boot-rows]"))), Boolean(early));
      return;
    }
    if (emptyPins) {
      await first.focus();
      const frames = await page.evaluateHandle(() => {
        const raf = window.requestAnimationFrame.bind(window);
        let scheduled = 0;
        window.requestAnimationFrame = callback => { scheduled++; return raf(callback); };
        return () => scheduled;
      });
      pushed(1, []);
      // A later message on the same socket confirms delivery of the pin page.
      await page.evaluate(() => new Promise(done => {
        const socket = ccxBoot.takeSocket("fixture");
        const received = event => {
          if (JSON.parse(event.data).id !== "after-pins") return;
          socket.removeEventListener("message", received);
          done();
        };
        socket.addEventListener("message", received);
        socket.send(JSON.stringify({ id: "after-pins", method: "thread/loaded/list", params: {} }));
      }));
      assert.equal(await frames.evaluate(count => count()), 0);
      await expect(first).toBeFocused();
      return;
    }
    if (changeAccount) {
      const previous = await first.elementHandle();
      newAccount = true;
      peer.send(JSON.stringify({ method: "account/updated", params: { reason: "logout" } }));
      await first.waitFor({ state: "detached" });
      pushed(1, [pin]);
      await previous.evaluate(button => button.click());
      assert(!new URL(page.url()).searchParams.has("thread"));
      await previous.dispose();
      releaseApp();
      await rows.filter({ hasText: "Other account" }).waitFor();
      assert.equal(await rows.count(), 1);
    } else if (click) {
      await first.press("Enter");
      releaseApp();
      await page.waitForFunction(() => {
        const editor = document.getElementById("message");
        return editor?.getClientRects().length && !editor.disabled && !editor.readOnly;
      });
      assert.equal(new URL(page.url()).searchParams.get("thread"), ids[0]);
      pushed(1, [pin]);
    } else {
      const original = early && await first.elementHandle();
      await first.focus();
      if (press === "space") await page.keyboard.down("Space");
      if (press === "mouse") {
        const { x, y, width, height } = await first.boundingBox();
        await page.mouse.move(x + width / 2, y + height / 2);
        await page.mouse.down();
      }
      if (losePins) {
        await page.clock.fastForward(30_100);
        await page.clock.runFor(2_100);
      } else pushed(1, press ? [pin, row(ids[0], "Recent session renamed", true)] : [pin]);
      await expect.poll(() => rows.evaluateAll(nodes => nodes.map(n => n.dataset.threadId))).toEqual([ids[1], ids[0]]);
      await expect(first).toBeFocused();
      if (original) {
        assert(await original.evaluate(button => button === document.activeElement));
        await original.dispose();
      }
      if (press) {
        await expect(first.locator(".row-title")).toHaveText("Recent session renamed");
        if (press === "mouse") await page.mouse.up();
        else await page.keyboard.up("Space");
        await expect.poll(() => new URL(page.url()).searchParams.get("thread")).toBe(ids[0]);
      }
      releaseApp();
      if (press) {
        await expect(page.locator("#message")).toBeEditable();
        const adopted = page.locator("#session-list:not([data-boot-rows]) .session-row");
        await expect(adopted.filter({ hasText: pin.name })).toBeVisible();
      } else {
        await page.locator("#session-list:not([data-boot-rows]) .session-row").first().waitFor();
        await expect(first).toBeFocused();
      }
      if (losePins) assert(pinsRequested >= (regular ? 2 : 1));
      else assert.equal(pinsRequested, 0);
    }
    if (!losePins && !changeAccount && !click) assert.deepEqual(listing, []);
  } finally {
    releaseApp();
    await page.close();
  }
}

async function verifyReorderedSelection(browser, principal, boot) {
  const page = await browser.newPage();
  const rows = ids.map((id, i) => ({ id, name: id, cwd: "/work", source: "cli", updatedAt: 100,
    recencyAt: 102 - i, historyMode: "paginated", status: { type: "idle" } }));
  const later = { ...rows[0], id: "00000000-0000-4000-8000-000000000003", name: "Later page" };
  const boundary = { ...later, id: "00000000-0000-4000-8000-000000000004", recencyAt: 99 };
  later.recencyAt = 99;
  const pendingLoaded = [];
  let finishPins, pinsReady = false;
  const pinned = [later, rows[1]].map(row => ({ ...row, section: { id: section } }));
  let releaseApp, finishPage, finishOwner;
  const held = new Promise(resolve => { releaseApp = resolve; });
  try {
    await fixture(ids, ({ method, id, params, peer }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.181.0", webCatalogBoot: boot });
      else if (method === "thread/list" && params.currentAccountOnly && params.sourceKinds?.includes("interactive")) {
        if (params.sectionId) {
          // A pin-order update can move selected rows after the recent reply has painted.
          if (pinsReady) reply({ ...empty, data: pinned });
          else finishPins = () => { pinsReady = true; reply({ ...empty, data: pinned }); };
        } else if (params.cursor) finishPage = () => reply({ ...empty, data: [later] });
        else reply({ data: [...rows, boundary], nextCursor: "next", readStates: {} });
      } else if (method === "thread/loaded/list") pendingLoaded.push(() => reply(empty));
      else if (method === "web/scheduledWakes") reply({ wakes: {} });
      else if (method === "web/catalogViews/owner")
        finishOwner = () => reply({ owner: "a".repeat(64), accountPrincipal: principal });
      else return false;
      return true;
    })(page);
    await page.route("**/app.js", async route => { await held; await route.fallback(); });
    await page.goto(origin + "/#token=fixture", { waitUntil: "commit" });
    const early = page.locator("#session-list[data-boot-rows] .session-row");
    if (boot) await expect.poll(() => early.evaluateAll(nodes => nodes.map(node => node.dataset.threadId))).toEqual(ids);
    releaseApp();
    await expect.poll(() => Boolean(finishPage && finishPins)).toBe(true);
    if (!boot) { finishPage(); finishPins(); }
    for (const id of ids) await page.locator(`.session-row[data-thread-id="${id}"]`).click({ modifiers: ["Control"] });
    const actions = page.locator("#selection-actions");
    await expect(actions).toHaveAttribute("aria-disabled", "true");
    if (boot) { finishPage(); finishPins(); }
    const checked = page.locator('#session-list:not([data-boot-rows]) .session-row[aria-pressed="true"]');
    const checkedIds = () => checked.evaluateAll(nodes => nodes.map(node => node.dataset.threadId));
    const reordered = [...ids].reverse();
    await expect.poll(checkedIds).toEqual(reordered);
    if (!principal) {
      await page.locator(`#session-entry-${later.id} .session-row`).click({ modifiers: ["Control"] });
      reordered.unshift(later.id);
    }
    for (const finish of pendingLoaded) finish();
    await expect.poll(async () => Boolean(finishOwner) || await actions.isEnabled()).toBe(true);
    await page.locator("#select-sessions").click();
    await expect.poll(() => Boolean(finishOwner)).toBe(true);
    finishOwner();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(actions).toBeEnabled();
    await expect.poll(checkedIds).toEqual(reordered);
  } finally {
    releaseApp();
    await page.close();
  }
}

async function verifyReload(browser, filtered) {
  const page = await browser.newPage();
  let release, listed;
  const held = new Promise(resolve => { release = resolve; });
  try {
    await fixture(ids, ({ id, method, params, peer }) => {
      if (method === "initialize")
        peer.send(JSON.stringify({ id, result: { userAgent: "codex/0.181.0", webCatalogBoot: true } }));
      else if (method === "thread/list") {
        peer.send(JSON.stringify({ id, result: { ...empty, data: params.sectionId ? [] :
          ids.map((id, n) => ({ id, name: "Fixture " + n, cwd: "/project", source: "cli", status: { type: "idle" } })) } }));
        if (id === "web-boot-catalog-0") listed?.();
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=fixture");
    const full = page.locator("#session-list:not([data-boot-rows]) .session-row:visible");
    await expect(full).toHaveCount(2);
    if (filtered) {
      await page.locator("#query").fill("Fixture 1");
      await expect(full).toHaveCount(1);
    } else {
      await page.evaluate(() => window.addEventListener("beforeunload", () => {
        const catalog = document.getElementById("catalog");
        document.getElementById("session-list").style.minHeight = "200vh";
        catalog.scrollTop = 80;
      }, { once: true }));
    }
    await page.route("**/app.js", async route => { await held; await route.fallback(); });
    const received = new Promise(resolve => { listed = resolve; });
    await page.reload({ waitUntil: "commit" });
    await received;
    await page.locator("#session-list").waitFor({ state: "attached" });
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const early = page.locator("#session-list[data-boot-rows] .session-row");
    await expect(early).toHaveCount(filtered ? 0 : 2);
    release();
    await expect(full).toHaveCount(filtered ? 1 : 2);
    await expect(page.locator("#query")).toHaveValue(filtered ? "Fixture 1" : "");
  } finally {
    release();
    await page.close();
  }
}

async function verifyStreamedCatalog(browser) {
  const html = await require("node:fs/promises").readFile(
    require("node:path").join(__dirname, "../../src/agents_web/index.html"), "utf8",
  );
  const split = html.indexOf('<div class="catalog-jump-slot">');
  assert(split > html.indexOf('id="session-list"'));
  const list = html.indexOf('id="session-list"');
  const status = html.indexOf('id="list-empty"');
  const first = html.lastIndexOf("<", Math.min(list, status));
  let documentResponse, listChunk;
  const server = require("node:http").createServer((_req, response) => {
    documentResponse = response;
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.write(html.slice(0, first));
    listChunk = () => response.write(html.slice(first, split));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.addInitScript(() => {
      const request = window.requestAnimationFrame.bind(window), pending = [];
      window.requestAnimationFrame = callback => pending.push(callback);
      window.releaseFrames = () => {
        window.requestAnimationFrame = request;
        pending.forEach(request);
      };
    });
    let catalogReply;
    const sent = new Promise(resolve => { catalogReply = resolve; });
    await fixture(ids, ({ peer, id, method, params }) => {
      if (method === "initialize") {
        peer.send(JSON.stringify({ id, result: { userAgent: "codex/0.181.0", webCatalogBoot: true } }));
      } else if (method === "thread/list" && params.sourceKinds.includes("interactive")) {
        const data = params.sectionId ? [] : [{
          id: ids[0], name: null, preview: 'Attached file "/work/attachments/prompt-' + "ab".repeat(32) + '/Shipping notes.docx"', source: "cli", status: { type: "idle" }, cwd: "/work",
        }];
        peer.send(JSON.stringify({ id, result: { ...empty, data } }));
        if (data.length) catalogReply();
      } else return false;
      return true;
    }, base)(page);
    await page.route(base + "/", route => route.continue());
    await page.goto(base + "/#token=fixture", { waitUntil: "commit" });
    await sent;
    listChunk();
    const early = page.locator("#session-list[data-boot-rows] .session-row");
    await expect(early.locator(".row-title")).toHaveText("Shipping notes.docx");
    await expect(early.locator(".row-project")).toBeVisible();
    await expect(early.locator(".row-project > bdi")).toHaveText("/work");
    assert.equal(await page.evaluate(() => document.readyState), "loading");
    await expect(page.locator("#list-empty")).toBeAttached();
    await expect(page.locator("#list-empty")).toBeHidden();
    await early.focus();
    await page.evaluate(() => window.releaseFrames());
    documentResponse.end(html.slice(split));
    const full = page.locator("#session-list:not([data-boot-rows]) .session-row");
    await expect(full).toBeFocused();
    await expect(full.locator(".row-title")).toHaveText("Shipping notes.docx");
    assert.deepEqual(errors, []);
  } finally {
    documentResponse?.end();
    await page.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    await verifyOpeningStatuses(browser);
    await verify(browser, "opening search");
    await compressedCatalogOrder(browser);
    await verifyStreamedCatalog(browser);
    for (const boot of [true, false])
      for (const principal of [true, false]) await verifyReorderedSelection(browser, principal, boot);
    for (const filtered of [false, true]) await verifyReload(browser, filtered);
    for (const move of [false, true]) await verifyReconnectFocus(browser, move);
    for (const mode of ["delayed selection", "delayed selection account", "delayed click", "delayed enter", "delayed unavailable", "delayed account", "delayed filter", "delayed navigation", "partial space", "partial press", "press handoff", "space handoff", "space wheel", "focus", "read receipts", "live status", "malformed receipt", "receipt request", "account", "activate", "combined", "slow module", "empty opening", "withdraw title", "unavailable", "legacy", "back before opening", "logout before opening", "long", "fallback"]) await verify(browser, mode);
    await verify(browser, "middle click");
    if (browser.browserType().name() === "chromium") await verify(browser, "touch handoff");
    await verify(browser, "failed excerpt");
    for (const early of [true, false]) {
      await adoptPushedPages(browser, { early, unorderedPins: true });
      await adoptPushedPages(browser, { early, unorderedPins: "failed" });
      await adoptPushedPages(browser, { early });
      await adoptPushedPages(browser, { early, click: true });
      await adoptPushedPages(browser, { early, changeAccount: true });
    }
    for (const press of ["space", "mouse"]) await adoptPushedPages(browser, { early: true, press });
    await adoptPushedPages(browser, { early: true, emptyPins: true });
    await adoptPushedPages(browser, { losePins: true });
    await adoptPushedPages(browser, { losePins: true, regular: true });
    await adoptPushedPages(browser, { losePins: true, regular: true, legacy: true });
    for (const early of [true, false]) await adoptPushedPages(browser, { early, holdFrame: true });
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
