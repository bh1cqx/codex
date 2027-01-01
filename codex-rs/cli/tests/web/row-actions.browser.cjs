// Run with Playwright installed. All sessions and daemon responses are local fixtures.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright");

const assets = path.resolve(__dirname, "../../src/agents_web");
const origin = "http://127.0.0.1:3001";

function stylesheets(url) {
  if (url.search === "?panel=terminal") return ["xterm.css", "terminal-panel.css"];
  if (url.search === "?panel=viewer") return ["diff-panel.css", "file-preview.css"];
  return ["style.css", "navigation.css", "statusline.css"];
}

function fixture(ids, onRequest, baseUrl = origin, onNotification) {
  const threads = ids.map((id, i) => ({
    id,
    name: `Fixture ${i}`,
    cwd: "/project",
    updatedAt: ids.length - i,
    status: { type: "idle" },
    historyMode: "paginated",
    canAcceptDirectInput: true,
  }));
  const pinned = new Set();
  return async (page) => {
    await page.route(`${baseUrl}/**`, async (route) => {
      const url = new URL(route.request().url());
      const file = url.pathname.slice(1) || "index.html";
      const type = {
        ".html": "text/html",
        ".js": "text/javascript",
        ".css": "text/css",
      }[path.extname(file)];
      if (!type || path.basename(file) !== file) return route.abort();
      const files = file === "style.css" ? stylesheets(url) : [file];
      let body = (await Promise.all(
        files.map((name) => fs.readFile(path.join(assets, name), "utf8")),
      )).join("\n");
      if (file === "index.html") {
        const view = url.searchParams.get("view");
        if (view === "file" || view === "diff")
          body = body.replace("<html ", `<html data-session-window data-${view}-window `);
        if (view === "file")
          body = body.replace('<script id="browser-app"', '<link id="file-window-style" rel="stylesheet" href="/file-preview.css"><script id="browser-app"');
      }
      await route.fulfill({ contentType: type, body });
    });
    await page.routeWebSocket("**/rpc", (peer) => {
      peer.onMessage((message) => {
        const { id, method, params, result: response } = JSON.parse(message);
        if (id == null) {
          onNotification?.(method, params, peer);
          return;
        }
        if (onRequest?.({ peer, id, method, params, response })) return;
        if (method.startsWith("web/tmux/")) {
          const reply = (response) =>
            peer.send(JSON.stringify({ id, ...response }));
          reply({ result: { sessions: [] } });
          return;
        }
        const thread = threads.find((row) => row.id === params?.threadId);
        let result = { data: [], nextCursor: null };
        if (method === "initialize") result = { webSavedOpening: true };
        if (method === "web/session/opening") {
          if (!thread) {
            peer.send(JSON.stringify({ id, error: { code: -32000, message: "Session unavailable." } }));
            return;
          }
          result = { threadId: thread.id, message: null };
        }
        if (method === "web/permissionModes/list") result = { modes: [] };
        if (method === "web/autoAnswer/get")
          result = { threadId: params.threadId, enabled: false };
        if (method === "web/preferences/get")
          result = {
            colorScheme: "system",
            palette: "github",
            activityGroups: "auto",
          };
        if (
          method === "thread/list" &&
          !params.archived &&
          !params.sourceKinds?.length
        )
          result.data = threads.filter(
            (row) => !row.archived && (!params.sectionId || pinned.has(row.id)),
          );
        if (method === "thread/read" || method === "thread/resume") {
          result = { thread, initialTurnsPage: { data: [], nextCursor: null } };
        }
        if (method === "web/scheduledWakes") result = { wakes: {} };
        if (method === "thread/section/move") {
          if (params.sectionId) pinned.add(thread.id);
          else pinned.delete(thread.id);
        }
        if (method === "thread/name/set") thread.name = params.name;
        if (method === "thread/archive") thread.archived = true;
        peer.send(JSON.stringify({ id, result }));
      });
    });
  };
}

const session = (page, id) =>
  page.locator(`.session-row[data-thread-id="${id}"]`);
const entryFor = (row) => row.locator("xpath=ancestor::li[1]");
async function verifyPinSpacing(page, threadId, buttonSize) {
  const { size, gap } = await page.evaluate((id) => {
    const entry = document.getElementById(`session-entry-${id}`);
    if (!entry) throw new Error(`Session row missing for ${id}`);
    const pin = entry.querySelector(".row-pin").getBoundingClientRect();
    const title = entry.querySelector(".row-title").getBoundingClientRect();
    return { size: pin.width, gap: title.left - pin.right };
  }, threadId);
  assert.equal(size, buttonSize);
  assert.equal(gap, 8);
}
const item = (page, name) => page.getByRole("menuitem", { name, exact: true });
const action = (row, name) =>
  entryFor(row)
    .locator(".row-swipe-actions")
    .getByRole("button", { name, exact: true });
const dialogButton = (page, name) =>
  page.locator("#dialog-actions").getByRole("button", { name, exact: true });

async function updateName(page, row, name, touch = false) {
  await page.locator("#dialog-body input").fill(name);
  const save = dialogButton(page, "Save name");
  if (touch) await save.tap();
  else await save.click();
  await row.filter({ hasText: name }).waitFor();
}

async function desktop(page, ids, observer) {
  const [active, target] = ids;
  const row = session(page, target);
  const menu = page.getByRole("menu");
  await session(page, active).click();
  await page.locator("#conversation-title").waitFor();
  await row.click({ button: "right" });
  for (const label of ["Pin", "Rename", "Copy ID", "Archive"])
    await item(page, label).waitFor();
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  assert(await row.evaluate((e) => e.contains(document.activeElement)));
  await row.press("Shift+F10");
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowUp");
  assert(
    await item(page, "Copy ID").evaluate((e) => e === document.activeElement),
  );
  await page.keyboard.press("Enter");
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    target,
  );

  await row.press("ContextMenu");
  await item(page, "Pin").click();
  await page.waitForFunction(
    (id) => document.querySelector(".session-row")?.dataset.threadId === id,
    target,
  );
  await observer.locator("#refresh").click();
  await observer.waitForFunction(
    (id) => document.querySelector(".session-row")?.dataset.threadId === id,
    target,
  );
  await verifyPinSpacing(page, target, 32);
  const entry = entryFor(row);
  const handle = entry.getByRole("button", { name: /^Unpin /, pressed: true });
  await handle.waitFor();
  assert.equal(await entry.locator(".session-face .row-pin").count(), 1);
  const glyph = await handle.evaluate((button) => {
    const { maskImage, width, height } = getComputedStyle(button, "::before");
    return { painted: maskImage !== "none", width, height };
  });
  assert.deepEqual(glyph, { painted: true, width: "14px", height: "14px" });
  const more = entry.getByRole("button", { name: /^Actions for / });
  await more.click();
  await item(page, "Unpin").waitFor();
  await page.keyboard.press("Home");
  assert(
    await item(page, "Unpin").evaluate((e) => e === document.activeElement),
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  assert(await more.evaluate((e) => e === document.activeElement));

  await row.click({ button: "right" });
  await session(observer, target).click({ button: "right" });
  await item(observer, "Unpin").click();
  await entry.locator('.row-pin[aria-pressed="false"]').waitFor();
  assert(await menu.isHidden(), "The menu stayed at the row's pinned position");
  assert(await row.evaluate((el) => el === document.activeElement));
  await row.click({ button: "right" });
  await item(page, "Pin").waitFor();
  await item(page, "Rename").click();
  await updateName(page, row, "Renamed desktop fixture");
  await row.locator(".row-title .sr-only").waitFor({ state: "detached" });
  await row.click({ button: "right" });
  await item(page, "Archive").click();
  await page
    .locator("#dialog-body")
    .getByText(/Renamed desktop fixture/)
    .waitFor();
  assert.equal(
    await page.evaluate(() => document.activeElement?.textContent),
    "Cancel",
  );
  await dialogButton(page, "Cancel").click();
  await row.waitFor();
  assert.equal(new URL(page.url()).searchParams.get("thread"), active);
  await row.click({ button: "right" });
  await item(page, "Archive").click();
  await dialogButton(page, "Archive").click();
  await row.waitFor({ state: "detached" });
  assert.equal(new URL(page.url()).searchParams.get("thread"), active);
  await page
    .locator(`.session-row[aria-current="true"][data-thread-id="${active}"]`)
    .waitFor();
}

// CDP sends trusted touch events and lets Chromium arbitrate vertical scrolling.
async function touchPath(
  cdp,
  row,
  points,
  { cancel = false, armed, secondFinger = false } = {},
) {
  await row.scrollIntoViewIfNeeded();
  const box = await row.boundingBox();
  const sign = Math.sign(points.find(([x]) => x)?.[0] || 1);
  const x = box.x + (sign > 0 ? 38 : box.width - 38);
  const y = box.y + box.height / 2;
  const touch = (type, dx = 0, dy = 0) =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: ["touchEnd", "touchCancel"].includes(type)
        ? []
        : [{ id: 1, x: x + dx, y: y + dy }],
    });
  await touch("touchStart");
  let lastX = 0;
  let lastY = 0;
  for (const [endX, endY] of points) {
    for (let i = 1; i <= 6; i++)
      await touch(
        "touchMove",
        lastX + ((endX - lastX) * i) / 6,
        lastY + ((endY - lastY) * i) / 6,
      );
    lastX = endX;
    lastY = endY;
  }
  if (armed) {
    await row
      .page()
      .waitForFunction(
        ([id, key]) =>
          document
            .querySelector(`.session-row[data-thread-id="${id}"]`)
            ?.closest("li").dataset.swipeArmed === key,
        [await row.getAttribute("data-thread-id"), armed],
      );
    await entryFor(row)
      .getByText(/release to/i)
      .first()
      .waitFor();
  }
  if (secondFinger)
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [
        { id: 1, x: x + lastX, y: y + lastY },
        { id: 2, x: x + lastX, y: y + lastY + 12 },
      ],
    });
  await touch(cancel ? "touchCancel" : "touchEnd");
}

async function mobile(page, ids) {
  const target = ids[2],
    row = session(page, target);
  const cdp = await page.context().newCDPSession(page);
  const width = (await row.boundingBox()).width;
  const swipe = (dx, opts) => touchPath(cdp, row, [[Math.round(dx), 0]], opts);
  const entry = entryFor(row);
  const clear = () => page.locator("#catalog-title").tap();
  const catalog = () =>
    assert.equal(new URL(page.url()).searchParams.has("thread"), false);
  const before = await entry.boundingBox();
  await swipe(17);
  assert.equal(await entry.locator(".row-swipe-actions").count(), 0);
  catalog();
  await swipe(45);
  assert.deepEqual(
    await entry.locator("[data-swipe-action]").allTextContents(),
    ["Pin"],
  );
  await action(row, "Pin").tap();
  await page.waitForFunction(
    (id) => document.querySelector(".session-row")?.dataset.threadId === id,
    target,
  );
  await swipe(95);
  assert.deepEqual(
    await entry.locator("[data-swipe-action]").allTextContents(),
    ["Unpin", "Copy ID"],
  );
  await action(row, "Copy ID").tap();
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    target,
  );
  catalog();
  await swipe(-45);
  assert.deepEqual(
    await entry.locator("[data-swipe-action]").allTextContents(),
    ["Archive"],
  );
  await action(row, "Archive").tap();
  await dialogButton(page, "Cancel").tap();
  await page.locator("#dialog").waitFor({ state: "hidden" });
  await swipe(-95);
  assert.deepEqual(
    await entry.locator("[data-swipe-action]").allTextContents(),
    ["Archive", "Rename"],
  );
  await action(row, "Rename").tap();
  await updateName(page, row, "Renamed by mobile tray", true);
  await page.evaluate(() => navigator.clipboard.writeText("untouched"));
  await swipe(width * 0.46, { armed: "copy" });
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    target,
  );
  await swipe(-width * 0.46, { armed: "rename" });
  await updateName(page, row, "Renamed by swipe", true);
  await swipe(width * 0.73, { armed: "pin" });
  await row.locator(".row-title .sr-only").waitFor({ state: "detached" });
  await swipe(-width * 0.73, { armed: "archive" });
  await page
    .locator("#dialog-body")
    .getByText(/Renamed by swipe/)
    .waitFor();
  await dialogButton(page, "Cancel").tap();
  await page.locator("#dialog").waitFor({ state: "hidden" });
  await touchPath(cdp, row, [
    [width * 0.73, 0],
    [12, 0],
  ]);
  await clear();
  await swipe(-width * 0.73, { cancel: true, armed: "archive" });
  await swipe(-width * 0.73, {
    cancel: true,
    armed: "archive",
    secondFinger: true,
  });
  assert.equal(await page.locator("#dialog").isVisible(), false);
  catalog();

  const more = entry.getByRole("button", { name: /^Actions for / });
  await swipe(45);
  await row.tap();
  catalog();
  assert.equal(await entry.locator(".row-swipe-actions").count(), 0);
  await more.tap();
  await item(page, "Pin").waitFor();
  await item(page, "Copy ID").tap();
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    target,
  );
  const height = (await entry.boundingBox()).height;
  assert.equal(Math.round(height), Math.round(before.height));
  assert.ok(height < 70, `Mobile row height was ${height}px`);
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );

  await page.locator("#catalog").evaluate((node) => {
    node.scrollTop = 0;
  });
  await touchPath(cdp, row, [[10, -150]]);
  await page.waitForFunction(
    () => document.querySelector("#catalog").scrollTop > 0,
  );
  catalog();
  await row.tap();
  await page.waitForFunction(
    (id) => new URL(location.href).searchParams.get("thread") === id,
    target,
  );
  await page.locator("#back").tap();
  const toArchive = session(page, ids[3]);
  await touchPath(cdp, toArchive, [[-width * 0.73, 0]], { armed: "archive" });
  await dialogButton(page, "Archive").tap();
  await toArchive.waitFor({ state: "detached" });
  await row.waitFor();
  catalog();
}

async function wideTouch(page, ids) {
  const [active, target, next] = ids;
  const row = session(page, target);
  const cdp = await page.context().newCDPSession(page);
  const reveal = async () => {
    await touchPath(cdp, row, [[45, 0]]);
    await action(row, "Pin").waitFor();
  };
  const hidden = () =>
    entryFor(row).locator(".row-swipe-actions").waitFor({ state: "detached" });
  await session(page, active).tap();
  await page.locator("#message:enabled").waitFor();
  await reveal();
  await action(row, "Pin").focus();
  await page.keyboard.press("Escape");
  await hidden();
  assert(await row.evaluate((node) => node === document.activeElement));
  await reveal();
  await page.locator("#message").focus();
  await hidden();
  assert.equal(new URL(page.url()).searchParams.get("thread"), active);
  await reveal();
  await page.keyboard.press("Control+k");
  await page.locator("#navigator-search").fill(next);
  await page.locator("#navigator [role=option]").first().waitFor();
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    (id) => new URL(location.href).searchParams.get("thread") === id,
    next,
  );
  await hidden();
  assert.equal(
    await entryFor(row).locator(".row-pin").getAttribute("aria-pressed"),
    "false",
  );
}

async function tmuxMenu(browser, ids) {
  const context = await browser.newContext({
    viewport: { width: 1024, height: 700 },
  });
  try {
    const page = await context.newPage();
    const lists = [];
    const opens = [];
    await fixture(ids, ({ peer, id, method, params }) => {
      if (!method.startsWith("web/tmux/")) return false;
      const reply = (response) =>
        peer.send(JSON.stringify({ id, ...response }));
      if (method === "web/tmux/list") lists.push(reply);
      else if (method === "web/tmux/open") opens.push({ params, reply });
      else throw new Error(`Unexpected method ${method}`);
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const [active, target, other] = ids;
    const row = session(page, target);
    const firstServer = { id: "$0", name: "shared", serverName: "primary" };
    const secondServer = {
      id: "other:$0",
      name: "shared",
      serverName: "other",
    };
    const menu = page.getByRole("menu");
    let count = 0;
    async function nextList() {
      await assertEventually(() => lists.length === count + 1);
      return lists[count++];
    }
    const a = { id: "$2", name: "abc" },
      b = { id: "$9", name: "other" };
    await row.click({ button: "right" });
    const interrupted = await nextList();
    const destinations = menu.getByRole("group", { name: "Open in tmux" });
    await page.setViewportSize({ width: 760, height: 700 });
    await destinations.waitFor({ state: "detached" });
    assert(await menu.isVisible());
    await page.setViewportSize({ width: 1024, height: 700 });
    const reloaded = await nextList();
    reloaded({ result: { sessions: [b] } });
    const destination = item(page, "Open in tmux other");
    await destination.focus();
    interrupted({ result: { sessions: [a] } });
    await page.setViewportSize({ width: 1023, height: 700 });
    assert.equal(await item(page, "Open in tmux abc").count(), 0);
    assert(await destination.evaluate((el) => document.activeElement === el));
    await page.setViewportSize({ width: 760, height: 700 });
    await destinations.waitFor({ state: "detached" });
    assert(await menu.evaluate((el) => el.contains(document.activeElement)));
    assert.equal(lists.length, 2);
    assert.equal(opens.length, 0);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1024, height: 700 });
    await session(page, active).click();
    await page.locator("#message:enabled").waitFor();
    await row.press("Shift+F10");
    const stale = await nextList();
    await page.keyboard.press("Escape");
    await session(page, other).click({ button: "right" });
    const current = await nextList();
    current({ result: { sessions: [b] } });
    await item(page, "Open in tmux other").waitFor();
    stale({ result: { sessions: [a] } });
    await item(page, "Open in tmux abc").waitFor({ state: "detached" });
    await page.keyboard.press("Escape");
    await row.press("Shift+F10");
    (await nextList())({
      error: { code: -32000, message: "test listing failure" },
    });
    await menu
      .getByText("Tmux sessions unavailable", { exact: true })
      .waitFor();
    assert.equal(
      await menu.getByRole("menuitem", { name: /Open in tmux/ }).count(),
      0,
    );
    await item(page, "Rename").waitFor();
    await page.keyboard.press("Escape");
    await row.press("Shift+F10");
    (await nextList())({ result: { sessions: [] } });
    await menu.getByText("No tmux sessions", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await row.press("Shift+F10");
    (await nextList())({
      result: { sessions: [a, b, firstServer, secondServer] },
    });
    const group = menu.getByRole("group", { name: "Open in tmux" });
    const open = group.getByRole("menuitem", {
      name: "Open in tmux abc",
      exact: true,
    });
    await open.waitFor();
    assert.equal(await group.getByRole("menuitem").count(), 4);
    for (const { serverName } of [firstServer, secondServer])
      await item(page, `Open in tmux shared (${serverName})`).waitFor();
    await open.evaluate((node) => {
      node.click();
      node.click();
    });
    await assertEventually(() => opens.length > 0);
    assert.deepEqual(
      opens.map(({ params }) => params),
      [{ threadId: target, sessionId: "$2" }],
    );
    opens[0].reply({ result: { reused: true, windowId: "@3", paneId: "%3" } });
    await menu.waitFor({ state: "hidden" });
    assert.equal(new URL(page.url()).searchParams.get("thread"), active);
  } finally {
    await context.close();
  }
}

async function assertEventually(check) {
  for (let i = 0; i < 100 && !check(); i++)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert(check());
}

async function noTmuxMenu(browser, ids, width, touch) {
  const context = await browser.newContext({
    viewport: { width, height: 720 },
    hasTouch: touch,
    isMobile: touch,
  });
  try {
    const page = await context.newPage();
    const requests = [];
    await fixture(ids, ({ peer, id, method }) => {
      if (!method.startsWith("web/tmux/")) return false;
      const reply = (response) =>
        peer.send(JSON.stringify({ id, ...response }));
      requests.push(method);
      reply({
        result: { sessions: [{ id: "$0", name: "should not appear" }] },
      });
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const row = session(page, ids[0]);
    await row.waitFor();
    if (touch) {
      const trigger = entryFor(row).getByRole("button", {
        name: /^Actions for /,
      });
      await trigger.tap();
    } else await row.click({ button: "right" });
    await item(page, "Rename").waitFor();
    assert.deepEqual(requests, []);
    assert.equal(
      await page.getByRole("menuitem", { name: /Open in tmux/ }).count(),
      0,
    );
  } finally {
    await context.close();
  }
}

async function verify(
  browser,
  { ids, url, phone, setup, width = phone ? 390 : 1280 },
) {
  const context = await browser.newContext({
    viewport: { width, height: phone ? 664 : 800 },
    isMobile: phone,
    hasTouch: phone,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  try {
    const page = await context.newPage();
    let observer;
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    if (setup) await setup(page);
    await page.goto(url);
    await session(page, ids[2]).waitFor();
    await verifyPinSpacing(page, ids[2], phone ? 44 : 32);
    if (!phone) {
      observer = await context.newPage();
      if (setup) await setup(observer);
      await observer.goto(url);
      await session(observer, ids[1]).waitFor();
    }
    if (phone && width >= 760) await wideTouch(page, ids);
    else if (phone) await mobile(page, ids);
    else await desktop(page, ids, observer);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

if (require.main === module) {
  (async () => {
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    const ids = Array.from(
      { length: 18 },
      (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    );
    try {
      await tmuxMenu(browser, ids);
      for (const [width, touch] of [
        [390, false],
        [390, true],
        [1000, true],
      ])
        await noTmuxMenu(browser, ids, width, touch);
      for (const width of [1280, 390, 320, 1000])
        await verify(browser, {
          ids,
          phone: width < 1280,
          width,
          url: origin + "/#token=test",
          setup: fixture(ids),
        });
    } finally {
      await browser.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}

// Inject a browser scroll adjustment while a live name update is laying out this row.
async function scrollDuringNextRename(entry, delta) {
  return entry.evaluate((node, amount) => {
    const pane = document.getElementById("catalog");
    const start = pane.scrollTop;
    const title = node.querySelector(".row-title");
    const property = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "title",
    );
    Object.defineProperty(title, "title", {
      set(value) {
        delete this.title;
        property.set.call(this, value);
        pane.scrollTop += amount;
      },
    });
    return start;
  }, delta);
}

module.exports = { fixture, origin, scrollDuringNextRename, stylesheets, verify };
