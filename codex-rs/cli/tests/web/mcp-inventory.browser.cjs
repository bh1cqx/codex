const assert = require("node:assert/strict");
const { chromium, expect, webkit } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const first = "00000000-0000-4000-8000-000000000001";
const second = "00000000-0000-4000-8000-000000000002";
const library = {
  name: "library",
  environmentId: "desk",
  runtimeStatus: "connected",
  authStatus: "oAuth",
  tools: [
    { name: "find_pages", description: "Find <draft> pages." },
    { name: "read_page", description: null },
  ],
  discoveryFailed: false,
};
const offline = {
  name: "indexer",
  environmentId: null,
  runtimeStatus: "failed",
  authStatus: "unknown",
  tools: [],
  discoveryFailed: true,
};

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1280, height: 800 },
    hasTouch: phone,
    isMobile: phone,
  });
  page.setDefaultTimeout(5000);
  const hit = (node) => phone ? node.tap() : node.click();
  const field = page.locator("#message");
  const dialog = page.getByRole("dialog", { name: "MCP tools", exact: true });
  const button = (name) => dialog.getByRole("button", { name, exact: true });
  const search = dialog.getByRole("searchbox", { name: "Filter servers and tools" });
  const details = (name) => dialog.locator("details").filter({
    has: page.locator("summary").filter({ hasText: name }),
  });
  async function inspect(server) {
    await expect(server.locator("summary")).toBeVisible();
    if ((await server.getAttribute("open")) === null) await hit(server.locator("summary"));
  }
  async function menu() {
    await hit(page.getByRole("button", { name: "Session actions", exact: true }));
    await hit(page.getByRole("menuitem", { name: "MCP tools", exact: true }));
    await expect(dialog).toBeVisible();
  }
  const requests = [], writes = [], errors = [];
  let socket;
  let handled = 0;
  async function pending(threadId, cursor = null) {
    await expect.poll(() => requests.length).toBe(handled + 1);
    const { peer, id, params } = requests[handled++];
    assert.equal(params.threadId, threadId);
    assert.equal(params.cursor ?? null, cursor);
    return {
      reply: (data, nextCursor = null) => peer.send(JSON.stringify({ id, result: { data, nextCursor } })),
      fail: (message) => peer.send(JSON.stringify({ id, error: { code: -32000, message } })),
    };
  }

  try {
    page.on("pageerror", (error) => errors.push(error.message));
    await fixture([first, second], (rpc) => {
      socket = rpc.peer;
      if (rpc.method === "initialize") {
        socket.send(JSON.stringify({ id: rpc.id, result: { userAgent: "codex/0.175.0" } }));
        return true;
      }
      if (["turn/start", "turn/steer", "mcpServer/tool/call"].includes(rpc.method))
        writes.push(rpc.method);
      if (rpc.method !== "web/mcp/list") return false;
      requests.push(rpc);
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + first + "#token=test");
    await field.fill("Keep my draft");
    assert.equal(requests.length, 0);
    await menu();
    (await pending(first)).reply([library, offline], "next-servers");
    const desk = details("desk"), indexer = details("indexer");
    await inspect(desk);
    await expect(desk).toContainText("library");
    await expect(desk).toContainText(/connected/i);
    await expect(desk).toContainText(/oauth/i);
    await expect(desk.getByText("read_page", { exact: true })).toBeVisible();
    await expect(desk.getByText("Find <draft> pages.", { exact: true })).toBeVisible();
    await inspect(indexer);
    await expect(indexer.getByText("Tool discovery failed.", { exact: true })).toBeVisible();

    await hit(button("Load more servers"));
    (await pending(first, "next-servers")).fail("The next page is unavailable.");
    await expect(dialog.getByRole("status")).toHaveText("The next page is unavailable.");
    await expect(button("Retry")).toBeVisible();
    await expect(desk.locator("summary")).toBeVisible();
    await hit(button("Retry"));
    const notes = Array.from({ length: 52 }, (_, index) => ({
      name: "note_" + String(index + 1).padStart(2, "0"),
      description: null,
    }));
    notes[50].description = "unbroken".repeat(48);
    const notebook = { ...library, environmentId: "tablet", tools: notes };
    (await pending(first, "next-servers")).reply([notebook]);
    const tablet = details("tablet");
    await search.fill("note_52");
    await expect(tablet.getByText("note_52", { exact: true })).toBeVisible();
    await expect(tablet.getByText("note_01", { exact: true })).toBeHidden();
    await search.fill("");
    await inspect(tablet);
    await expect(tablet).toContainText("library");
    await expect(tablet.getByText("note_50", { exact: true })).toBeVisible();
    await expect(tablet.getByText("note_51", { exact: true })).toHaveCount(0);
    const moreTools = tablet.getByRole("button", { name: "Show more tools", exact: true });
    const refresh = button("Refresh"), status = dialog.getByRole("status");
    const scroller = dialog.locator(".mcp-servers");
    const position = () => scroller.evaluate((list) => list.scrollTop);
    const fiftyFirst = tablet.getByText("note_51", { exact: true });
    for (const target of [moreTools, fiftyFirst]) {
      await hit(refresh);
      const delayed = await pending(first);
      if (target === moreTools) await moreTools.focus();
      else await hit(moreTools);
      await expect(target).toBeFocused();
      const before = await position();
      assert(before > 0);
      const refreshed = target === moreTools ? notebook : { ...notebook, authStatus: "bearerToken" };
      delayed.reply([library, offline, refreshed]);
      await expect(status).toHaveText("3 servers");
      await expect(target).toBeFocused();
      assert(Math.abs(await position() - before) <= 1, "Refresh moved the reading position");
    }
    await expect(tablet.getByText("note_52", { exact: true })).toBeVisible();
    await expect(moreTools).toBeHidden();
    if (phone) {
      assert(await dialog.evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        return bounds.left >= 0 && bounds.right <= innerWidth && node.scrollWidth <= node.clientWidth;
      }));
      assert(await tablet.evaluate((node) => node.scrollWidth <= node.clientWidth));
    }
    await expect(desk.locator("summary")).toBeVisible();
    await expect(button("Load more servers")).toBeHidden();

    await hit(refresh);
    const smaller = await pending(first);
    await fiftyFirst.focus();
    smaller.reply([library, offline, { ...notebook, tools: notes.filter(tool => tool.name !== "note_51") }]);
    await expect(status).toHaveText("3 servers");
    await expect(fiftyFirst).toBeHidden();
    const fallback = dialog.locator(":focus");
    await expect(fallback).toBeInViewport();
    assert(await fallback.evaluate((node) => node.matches("summary, button, input, dt")));

    await search.fill("library");
    await expect(desk.locator("summary")).toBeVisible();
    await expect(tablet.locator("summary")).toBeVisible();
    await expect(indexer).toBeHidden();
    await search.fill("find_pages");
    await expect(desk.getByText("find_pages", { exact: true })).toBeVisible();
    await expect(desk.getByText("read_page", { exact: true })).toBeHidden();
    await expect(tablet).toBeHidden();
    assert.equal(requests.length, handled);
    await hit(button("Close"));
    await expect(dialog).toBeHidden();
    await expect(field).toHaveValue("Keep my draft");

    await field.fill("/mcp");
    if (phone) await hit(page.locator("#send"));
    else await field.press("Enter");
    const olderSession = await pending(first);
    await expect(dialog).toBeVisible();
    await page.evaluate((id) => {
      history.pushState(null, "", "?thread=" + id);
      dispatchEvent(new PopStateEvent("popstate"));
    }, second);
    await expect(dialog).toBeHidden();
    await expect(page.locator("#conversation-title")).toContainText("Fixture 1");
    await menu();
    (await pending(second)).reply([{ ...library, name: "Current library" }]);
    const current = details("Current library").locator("summary");
    await expect(current).toBeVisible();
    olderSession.reply([{ ...library, name: "Previous library" }], "obsolete");
    // This notification follows the late reply on the same socket.
    socket.send(JSON.stringify({
      method: "thread/name/updated", params: { threadId: second, threadName: "Renamed session" },
    }));
    await expect(page.locator("#conversation-title")).toContainText("Renamed session");
    await expect(current).toBeVisible();
    await expect(details("Previous library")).toBeHidden();
    await expect(button("Load more servers")).toBeHidden();

    await hit(button("Refresh"));
    const olderAccount = await pending(second);
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await expect(dialog).toBeHidden();
    await hit(page.getByRole("button", { name: "Sessions", exact: true }));
    await hit(page.locator(`.session-row[data-thread-id="${second}"]`));
    await expect(field).toBeEnabled();
    await menu();
    const newAccount = await pending(second);
    olderAccount.reply([{ ...library, name: "Previous account" }], "obsolete");
    socket.send(JSON.stringify({
      method: "thread/name/updated", params: { threadId: second, threadName: "New account session" },
    }));
    await expect(page.locator("#conversation-title")).toContainText("New account session");
    await expect(details("Previous account")).toBeHidden();
    newAccount.reply([{ ...library, name: "Current account" }]);
    await expect(details("Current account").locator("summary")).toBeVisible();
    await hit(refresh);
    const lastRead = await pending(second);
    socket.send(JSON.stringify({ method: "thread/closed", params: { threadId: second } }));
    await expect(dialog).toBeHidden();
    lastRead.reply([library]);
    await hit(page.getByRole("button", { name: "Session actions", exact: true }));
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "MCP tools", exact: true })).toBeHidden();
    assert.equal(requests.length, handled);
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

async function unavailable(browser, saved) {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  let inventoryReads = 0, historyReads = 0;
  try {
    await fixture([first], ({ peer, id, method, params }) => {
      if (method === "web/mcp/list") inventoryReads++;
      if (method === "initialize") {
        const version = saved ? "0.175.0" : "0.134.0";
        peer.send(JSON.stringify({ id, result: { userAgent: "codex/" + version } }));
        return true;
      }
      if (saved && method === "thread/resume" && params.threadId === first) {
        peer.send(JSON.stringify({ id, error: {
          code: -32600,
          message: "cannot resume an unloaded multi-agent v2 sub-agent through its parent; resume the parent first, or use thread/read to inspect it",
        } }));
        return true;
      }
      if (method === "thread/turns/list" && params.threadId === first) historyReads++;
      return false;
    })(page);
    await page.goto(origin + (saved ? "/?thread=" + first : "/") + "#token=test");
    if (!saved) await page.locator(`.session-row[data-thread-id="${first}"]`).click();
    await expect(page.locator("#conversation-title")).toContainText("Fixture 0");
    const field = page.locator("#message");
    if (saved) {
      await expect(field).toBeDisabled();
      await expect.poll(() => historyReads).toBeGreaterThan(0);
      await page.getByRole("button", { name: "Dismiss notice" }).click();
    } else {
      await expect(field).toBeEditable();
      await field.fill("/m");
      const picker = page.locator("#composer-picker");
      await expect(picker.getByRole("option", { name: /^\/model\b/ })).toBeVisible();
      await expect(picker.getByRole("option", { name: /^\/mcp\b/ })).toBeHidden();
      await field.press("Escape");
    }
    await page.getByRole("button", { name: "Session actions", exact: true }).click();
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "MCP tools", exact: true })).toBeHidden();
    assert.equal(inventoryReads, 0);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const phone of [false, true]) await verify(browser, phone);
    for (const saved of [true, false]) await unavailable(browser, saved);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
