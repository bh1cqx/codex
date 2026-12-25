const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
const section = "__CODEX_PINNED_SECTION_ID__";
const empty = { data: [], nextCursor: null };
const longPrompt = "x".repeat(238) + "e\u0301" + "🧶".repeat(200_000);
async function verify(browser, mode) {
  const accountChange = mode === "account";
  const page = await browser.newPage();
  let releaseApp, gotReads, peer, generation = 0, initialized = 0, opening;
  let initializationNotices = 0;
  const combined = ["combined", "unavailable", "slow module"].includes(mode);
  const activate = combined || ["activate", "legacy", "back before opening", "logout before opening"].includes(mode);
  const held = new Promise(resolve => { releaseApp = resolve; });
  const reads = new Promise(resolve => { gotReads = resolve; });
  const first = new Set(), fresh = new Set(), resumed = [];
  try {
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
      if (method === "web/session/opening" && id === "web-boot-opening") {
        assert.equal(params.threadId, ids[1]);
        assert.equal(params.preview, true);
        assert.equal(params.resumeId, combined ? "web-boot-resume" : undefined);
        opening = () => {
          if (mode === "unavailable") {
            msg.peer.send(JSON.stringify({ id, error: { code: -32000, message: "Session unavailable" } }));
            return;
          }
          reply({ threadId: ids[1], message: "Pinned reply" });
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
        key = params.sectionId ? "pins" : "recent";
        const row = (n, pinned) => ({ id: ids[n], name: generation ? "New account" : n ? "Pinned" : "Recent",
          updatedAt: 100 - n, cwd: "/work", source: "cli", status: { type: "idle" },
          historyMode: "paginated", ...(mode === "long" && !n && { name: null, preview: longPrompt }),
          ...(pinned && { section: { id: section } }) });
        const data = key === "pins" ? generation ? [] : [row(1, true)] : [row(0)];
        result = { ...empty, data, readStates: {} };
      } else if (method === "thread/loaded/list") result = empty;
      else if (method === "web/scheduledWakes") result = { wakes: {} };
      else return false;
      (String(id).startsWith("web-boot-catalog-") ? first : fresh).add(key);
      reply(result);
      if (first.size === 4) gotReads();
      return true;
    }, origin, method => { if (method === "initialized") initializationNotices++; })(page);
    await page.route("**/app.js", async route => { await held; await route.fallback(); });
    await page.goto(origin + "/#token=fixture", { waitUntil: "commit" });
    await Promise.race([reads, page.waitForTimeout(5000).then(() => { throw Error("Expected startup catalog reads"); })]);
    const early = page.locator("#session-list[data-boot-rows] .session-row");
    await early.first().waitFor();
    assert.deepEqual(await early.evaluateAll(nodes => nodes.map(n => n.dataset.threadId)), [ids[1], ids[0]]);
    const firstButton = early.first();
    assert.equal(await firstButton.innerText(), "Pinned");
    if (mode === "focus") await firstButton.focus();
    if (mode === "long") assert.equal(await early.last().innerText(), "x".repeat(238) + "…");
    if (mode === "fallback") {
      const texts = ["Ж", "م", "กิ", "🙂", "👩‍🔧", "🇹🇭", "e\u0301"];
      const prefixes = await page.evaluate(units => units.map(unit =>
        ccxBoot.catalogLabel(unit.repeat(400))), texts);
      assert.deepEqual(prefixes, texts.map(unit => unit.repeat(Math.floor(239 / unit.length)) + "…"));
    }
    if (activate) {
      await firstButton.press("Enter");
      assert.equal(new URL(page.url()).searchParams.get("thread"), ids[1]);
      assert.equal(await early.count(), 0);
      if (combined) {
        await expect.poll(() => Boolean(opening)).toBe(true);
        await expect(page.locator("#conversation-empty")).toHaveText("Opening conversation…");
        await expect(page.locator("#message")).toBeDisabled();
        assert.deepEqual(resumed, []);
        assert.equal(initializationNotices, 0);
        if (mode === "slow module") {
          opening();
          await expect(page.locator("#opening-message")).toHaveText("Pinned reply");
          await expect(page.locator("#message")).toBeDisabled();
        } else {
          releaseApp();
          await expect(page.locator("#connection")).toHaveAttribute("data-state", "connected");
          opening();
        }
      } else if (mode === "activate") {
        await expect.poll(() => resumed).toEqual([ids[1]]);
        await expect(page.locator("#opening-message")).toHaveText("Pinned reply");
      } else if (mode === "legacy") {
        assert.equal(opening, undefined);
      } else {
        await expect.poll(() => Boolean(opening)).toBe(true);
        if (mode === "back before opening") await page.goBack({ waitUntil: "commit" });
        else peer.send(JSON.stringify({ method: "account/updated", params: { reason: "logout" } }));
        opening();
        await expect(page.locator("#opening-message")).toBeHidden();
      }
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
    assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(n => n.dataset.threadId)),
      accountChange ? [ids[0]] : [ids[1], ids[0]]);
    assert.equal(fresh.size, accountChange ? 4 : 0);
    if (mode === "long") assert.equal(await rows.last().locator(".row-title > bdi").innerText(), "x".repeat(238) + "…");
    if (mode === "focus") assert.equal(await rows.first().evaluate(n => n === document.activeElement), true);
  } finally {
    releaseApp();
    await page.close();
  }
}
async function adoptPushedPages(browser) {
  const page = await browser.newPage();
  const listing = [];
  let initialize, releaseInit;
  const receivedInit = new Promise(resolve => { initialize = resolve; });
  try {
    await fixture(ids, ({ peer, id, method, params }) => {
      if (method === "initialize") {
        assert.equal(params.webCatalogPages, true);
        releaseInit = () => {
          peer.send(JSON.stringify({ id, result: { userAgent: "codex/0.181.0", webCatalogBoot: true,
            webCatalogPages: true } }));
          const row = { id: ids[0], name: "Pipelined session", cwd: "/work", source: "cli", updatedAt: 99,
            historyMode: "paginated", status: { type: "idle" } };
          for (const [i, data] of [[0, [row]], [1, []]])
            peer.send(JSON.stringify({ id: "web-boot-catalog-" + i, result: { data, nextCursor: null, readStates: {} } }));
        };
        initialize();
        return true;
      }
      if (method === "thread/list" && ["recency_at", "section_position"].includes(params.sortKey))
        listing.push(params);
      return false;
    })(page);
    await page.goto(origin + "/#token=fixture", { waitUntil: "load" });
    await receivedInit;
    releaseInit();
    await page.locator("#session-list:not([data-boot-rows]) .session-row").getByText("Pipelined session").waitFor();
    assert.deepEqual(listing, []);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const mode of ["focus", "account", "activate", "combined", "slow module", "unavailable", "legacy", "back before opening", "logout before opening", "long", "fallback"]) await verify(browser, mode);
    await adoptPushedPages(browser);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
