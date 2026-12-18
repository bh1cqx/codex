const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const sessionId = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ids = [1, 2, 3, 4].map(sessionId);
const newerIds = Array.from({ length: 35 }, (_, i) => sessionId(i + 5));
const entry = (page, id) => page.locator(`#session-entry-${id}`);
const pin = (page, id) => entry(page, id).locator(".row-pin");
const pinnedIds = (page) => page.locator('.row-pin[aria-pressed="true"]').evaluateAll(
  (pins) => pins.map((pin) => pin.closest("li").querySelector(".session-row").dataset.threadId),
);
const order = (page, expected) => expect.poll(() => pinnedIds(page)).toEqual(expected);
async function action(page, id, name) {
  await entry(page, id).locator(".row-more").click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

async function check(browser) {
  const context = await browser.newContext();
  context.setDefaultTimeout(5000);
  const [a, b, c, d] = ids;
  const writes = [], lookedUp = new Set();
  let legacyIdLookup = false;
  let loaded = [], holdScope = false, releaseScope;
  let owner = "a", catalogIds = ids, shared = [], socket, moveError;
  let accountPrincipal = true, ambiguousOwnerChecks = 0;
  const unsupported = { code: -32602, message: "unknown variant section_position" };
  let sectionError = unsupported;
  const refreshPins = page => page.getByRole("button", { name: "Refresh sessions" }).click();
  const rows = () => catalogIds.map((id, i) => ({
    id, name: `Notebook ${owner}-${Number(id.slice(-12))}`, cwd: "/workspace", source: "cli",
    updatedAt: 100 - i, historyMode: "paginated", status: { type: "idle" },
    canAcceptDirectInput: true,
  }));
  try {
    await fixture(ids, ({ method, params, id, peer }) => {
      socket = peer;
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.179.0" });
      else if (method === "web/catalogViews/owner") {
        if (!accountPrincipal && params?.includeDeviceScope) ambiguousOwnerChecks++;
        const result = {
          owner: owner.repeat(64), accountPrincipal,
          ...(params?.includeDeviceScope && accountPrincipal && { deviceScope: (owner === "a" ? "c" : "d").repeat(64) }),
        };
        if (params?.includeDeviceScope && holdScope) releaseScope = () => reply(result);
        else reply(result);
      } else if (method === "thread/loaded/list") {
        reply({ data: loaded, nextCursor: null });
      } else if (method === "thread/list") {
        if (params.sectionId && sectionError) {
          peer.send(JSON.stringify({ id, error: sectionError }));
        } else if (legacyIdLookup && params.includedThreadIds && params.sourceKinds?.length) {
          peer.send(JSON.stringify({ id, error: { code: -32602, message: "Unsupported source filter for ID lookup" } }));
        } else {
          const catalog = rows();
          const source = params.sectionId ? shared.map((key) => catalog.find((row) => row.id === key)) : catalog;
          const data = source.filter((row) => !params.archived &&
            (!params.sourceKinds?.length || params.sourceKinds.includes(row.source)) &&
            (!params.includedThreadIds || params.includedThreadIds.includes(row.id)));
          const start = Number(params.cursor ?? 0), end = start + params.limit;
          if (!params.sectionId) for (const id of params.includedThreadIds ?? []) lookedUp.add(id);
          reply({ data: data.slice(start, end), nextCursor: end < data.length ? String(end) : null });
        }
      } else if (method === "thread/read" || method === "thread/resume") {
        reply({ thread: rows().find((row) => row.id === params.threadId), initialTurnsPage: { data: [], nextCursor: null } });
      } else if (method === "thread/section/move") {
        writes.push(params);
        if (moveError) {
          peer.send(JSON.stringify({ id, error: moveError }));
          return true;
        }
        shared = shared.filter((key) => key !== params.threadId);
        if (params.sectionId) shared.push(params.threadId);
        reply({});
      } else return false;
      return true;
    })(context);

    const [page, other] = await Promise.all([context.newPage(), context.newPage()]);
    await Promise.all([page, other].map((tab) => tab.goto(origin + "/#token=test")));
    for (const tab of [page, other]) {
      await expect(tab.locator(".session-row"), "An unsupported pin query must leave saved sessions visible").toHaveCount(ids.length);
    }
    await expect(pin(page, a)).toBeEnabled();
    await action(page, a, "Pin on this device");
    await Promise.all([order(page, [a]), order(other, [a])]);
    await Promise.all([pin(page, b).click(), pin(other, c).click()]);
    await expect.poll(() => pinnedIds(page)).toHaveLength(3);
    const original = await pinnedIds(page);
    assert.equal(original[0], a);
    assert.deepEqual(original.toSorted(), [a, b, c]);
    await order(other, original);
    await other.close();
    const [first, second, third] = original;
    await action(page, third, "Move up in Pinned");
    await order(page, [first, third, second]);
    await page.reload();
    await order(page, [first, third, second]);
    await action(page, second, "Unpin on this device");
    await order(page, [first, third]);

    catalogIds = [...newerIds, ...ids];
    legacyIdLookup = true;
    lookedUp.clear();
    await page.reload();
    await order(page, [first, third]);
    assert(lookedUp.has(first) && lookedUp.has(third), "Older device pins are checked against the saved catalog");
    await expect(entry(page, second)).toHaveCount(0);
    legacyIdLookup = false;
    const query = page.locator("#query");
    await query.fill(second);
    await page.getByRole("button", { name: "Find session by ID" }).click();
    await action(page, second, "Pin on this device");
    await order(page, [second]);
    await action(page, second, "Unpin on this device");
    await expect(pin(page, second)).toHaveAttribute("aria-pressed", "false");
    await refreshPins(page);
    await expect(pin(page, second)).toHaveAttribute("aria-pressed", "false");
    await query.fill("");
    await expect(entry(page, second)).toHaveCount(0);

    legacyIdLookup = true;
    loaded = newerIds.slice(-9);
    await refreshPins(page);
    await expect(entry(page, loaded[0])).toBeVisible();
    const newest = catalogIds.shift();
    await refreshPins(page);
    await expect(entry(page, newest)).toHaveCount(0);
    await order(page, [first, third]);
    loaded = [];
    catalogIds = ids;
    legacyIdLookup = false;

    owner = "b";
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await expect(entry(page, a)).toContainText("Notebook b-1");
    await order(page, []);
    await pin(page, d).click();
    await order(page, [d]);
    owner = "a";
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await expect(entry(page, a)).toContainText("Notebook a-1");
    await order(page, [first, third]);
    accountPrincipal = false;
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await expect.poll(() => ambiguousOwnerChecks).toBeGreaterThan(0);
    await expect(page.locator(".session-row")).toHaveCount(ids.length);
    await order(page, []);
    await expect(pin(page, first)).toBeDisabled();
    await page.locator("#query").fill("Notebook a-4");
    await expect(entry(page, d)).toBeVisible();
    await expect(page.locator(".session-row:visible")).toHaveCount(1);
    await page.locator("#query").fill("");
    accountPrincipal = true;
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await order(page, [first, third]);

    const retry = page.getByRole("button", { name: "Retry loading sessions" });
    for (const failure of [
      { code: -32603, message: "Temporary list failure" },
      { code: -32602, message: "unknown field `otherFilter`, expected one of `cursor`, `sectionId`" },
      { code: -32600, message: "Thread sections are temporarily unavailable" },
    ]) {
      sectionError = failure;
      await page.reload();
      await expect(retry, failure.message).toBeVisible();
      await expect(page.locator(".session-row")).toHaveCount(0);
    }
    sectionError = { code: -32601, message: "Thread sections is not supported by the cloud backend yet." };
    await retry.click();
    await order(page, [first, third]);

    await pin(page, second).click();
    await order(page, [first, third, second]);
    shared = [d];
    sectionError = null;
    await refreshPins(page);
    await order(page, [d, first, third, second]);
    await action(page, second, "Move before session…");
    const dialog = page.getByRole("dialog", { name: "Move before session" });
    await expect(dialog.locator(".pin-rank")).toHaveText(["2", "3"]);
    assert.deepEqual(await dialog.locator("[data-destination]").evaluateAll(
      choices => choices.map(choice => choice.dataset.destination)), [first, third]);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await action(page, second, "Unpin on this device");
    await order(page, [d, first, third]);

    shared = [d, first];
    await refreshPins(page);
    await order(page, [d, first, third]);
    await entry(page, third).locator(".row-more").click();
    await expect(page.getByRole("menuitem", { name: "Unpin on this device" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /^Move .*Pinned/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    const handle = pin(page, third);
    await handle.hover();
    await page.mouse.down();
    await pin(page, first).hover();
    await expect(entry(page, third)).toHaveAttribute("data-pin-dragging", "");
    assert.equal(await entry(page, first).getAttribute("data-pin-drop"), null);
    await page.mouse.up();
    await order(page, [d, first, third]);
    await action(page, third, "Unpin on this device");
    await order(page, [d, first]);
    assert.deepEqual(writes, []);
    moveError = { code: -32603, message: "Temporary pin write failure" };
    await pin(page, third).click();
    await expect(page.locator("#notice").getByText(moveError.message)).toBeVisible();
    await expect(pin(page, third)).toHaveAttribute("aria-pressed", "false");
    await page.getByRole("button", { name: "Dismiss notice" }).click();
    moveError = null;
    await pin(page, second).click();
    await order(page, [d, first, second]);
    assert.deepEqual(writes.map((move) => move.threadId), [third, second]);
    moveError = { code: -32603, message: "Shared unpin refused" };
    await action(page, first, "Unpin");
    await expect(page.locator("#notice").getByText(moveError.message)).toBeVisible();
    assert.deepEqual(writes.at(-1), { threadId: first, sectionId: null });
    assert.deepEqual(shared, [d, first, second]);
    await page.getByRole("button", { name: "Dismiss notice" }).click();
    sectionError = unsupported;
    await refreshPins(page);
    await order(page, [first]);
    moveError = null;
    sectionError = null;
    await refreshPins(page);
    await order(page, [d, first, second]);
    holdScope = true;
    await page.reload();
    await expect.poll(() => Boolean(releaseScope)).toBe(true);
    await order(page, [d, first, second]);
    await action(page, first, "Unpin");
    holdScope = false;
    releaseScope();
    await order(page, [d, second]);
    assert.deepEqual(shared, [d, second]);
    const unpin = { threadId: first, sectionId: null };
    assert.deepEqual(writes.slice(2), [unpin, unpin]);
    sectionError = unsupported;
    await page.reload();
    await expect(pin(page, first)).toBeEnabled();
    await entry(page, first).locator(".row-more").click();
    await expect(page.getByRole("menuitem", { name: "Pin on this device", exact: true })).toBeVisible();
    await expect(pin(page, first)).toHaveAttribute("aria-pressed", "false");
    await order(page, []);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { await check(browser); } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
