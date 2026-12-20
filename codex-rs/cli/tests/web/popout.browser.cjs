// Run with Playwright installed. The child is opened by a desktop click in a separate browsing context.
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const primary = "00000000-0000-4000-8000-000000000001",
  other = "00000000-0000-4000-8000-000000000002";
const catalogCalls = new Set([
  "thread/list",
  "thread/loaded/list",
  "web/scheduledWakes",
  "web/tmux/list",
]);
function server() {
  const peers = new Map();
  let archived = false;
  return {
    archive(peer) {
      archived = true;
      peer.send(
        JSON.stringify({
          method: "thread/archived",
          params: { threadId: primary },
        }),
      );
    },
    peers,
    handle({ id, method, params, peer }) {
      if (!peers.has(peer)) peers.set(peer, []);
      peers.get(peer).push({ method, params });
      if (
        !["thread/resume", "thread/read", "thread/turns/list"].includes(method)
      )
        return false;
      if (archived && params.threadId === primary) {
        peer.send(
          JSON.stringify({
            id,
            error: { code: -32602, message: "Fixture thread is archived" },
          }),
        );
        return true;
      }
      if (method === "thread/turns/list") return false;
      const a = params.threadId === primary;
      const thread = {
        id: params.threadId,
        name: a ? "Independent fixture" : "Second fixture",
        cwd: "/project",
        canAcceptDirectInput: true,
        status: { type: "idle" },
      };
      const items = [
        {
          id: "u",
          type: "userMessage",
          content: [{ type: "text", text: "Find this prompt" }],
        },
        {
          id: "a",
          type: "agentMessage",
          text: a ? "Primary response" : "Other response",
        },
      ];
      const turn = { id: "t", items, status: "completed" };
      peer.send(
        JSON.stringify({
          id,
          result: {
            thread,
            initialTurnsPage: { data: [turn], nextCursor: null },
          },
        }),
      );
      return true;
    },
  };
}
const launch = (p) =>
  p.getByRole("button", { name: "Pop out session", exact: true });
async function hidden(p, ids) {
  for (const id of ids)
    assert(!(await p.locator("#" + id).isVisible()), id + " should be hidden");
}
async function verify(b) {
  const ctx = await b.newContext({ viewport: { width: 1380, height: 860 } });
  try {
    const srv = server();
    await fixture([primary, other], (q) => srv.handle(q))(ctx);
    const main = await ctx.newPage(),
      errors = [];
    ctx.on("page", (p) => p.on("pageerror", (e) => errors.push(e.message)));
    await main.goto(origin + "/#token=test");
    await main.locator(`[data-thread-id="${primary}"]`).click();
    await main
      .locator("#messages")
      .getByText("Primary response", { exact: true })
      .waitFor();
    await main.locator("#message").fill("Keep parent draft");
    const [child] = await Promise.all([
      ctx.waitForEvent("page"),
      launch(main).click(),
    ]);
    await child
      .locator("#messages")
      .getByText("Primary response", { exact: true })
      .waitFor();
    assert.equal(await child.evaluate(() => window.opener), null);
    const path = new URL(child.url());
    assert.equal(path.searchParams.get("thread"), primary);
    assert.equal(path.searchParams.get("view"), "session");
    assert.equal(path.hash, "");
    await hidden(child, [
      "catalog",
      "back",
      "new-session",
      "switch-session",
      "session-activity",
      "pop-out-session",
      "parent-session",
    ]);
    const box = child.locator("#message");
    const rename = child.locator("#rename-title");
    await rename.click();
    const renameForm = child.getByRole("dialog", {
      name: "Rename session",
      exact: true,
    });
    await renameForm
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    assert(await rename.evaluate((b) => b === document.activeElement));
    await child.locator("#thread-actions").click();
    const actions = child.locator("#thread-actions-menu");
    await actions
      .getByRole("menuitem", { name: "Rename", exact: true })
      .waitFor();
    assert.deepEqual(await actions.getByRole("menuitem").allInnerTexts(), [
      "Rename",
      "Copy session link",
      "Export conversation",
      "Turn outline",
      "Previous answer",
      "Next answer",
      "Terminal",
      "Background commands",
      "Preferences…",
    ]);
    assert.equal(await child.locator("dialog[open]").count(), 0);
    await actions
      .getByRole("menuitem", { name: "Preferences…", exact: true })
      .press("Enter");
    const preferences = child.getByRole("dialog", {
      name: "Preferences",
      exact: true,
    });
    await preferences.waitFor();
    await child.keyboard.press("Escape");
    await preferences.waitFor({ state: "hidden" });
    assert(
      await child
        .locator("#thread-actions")
        .evaluate((n) => n === document.activeElement),
    );
    await actions.waitFor({ state: "hidden" });
    assert.equal(await box.inputValue(), "");
    await box.fill("Keep my separate draft");
    assert.equal(
      await main.locator("#message").inputValue(),
      "Keep parent draft",
    );
    const peers = [...srv.peers.keys()];
    assert.equal(peers.length, 2);
    const ws = peers[1];
    await main.locator(`[data-thread-id="${other}"]`).click();
    await main
      .locator("#messages")
      .getByText("Other response", { exact: true })
      .waitFor();
    assert.equal(await box.inputValue(), "Keep my separate draft");
    for (const key of ["Control+k", "Meta+k"]) {
      await box.press(key);
      assert(!(await child.locator("#navigator").isVisible()));
    }
    await box.fill("/");
    await child.locator("#composer-options [role=option]").first().waitFor();
    const choices = await child
      .locator("#composer-options [role=option] strong")
      .allTextContents();
    for (const name of ["/agents", "/new", "/resume", "/fork", "/archive"])
      assert(!choices.includes(name));
    for (const cmd of ["/agents", "/new", "/resume", "/fork", "/archive"]) {
      await box.fill(cmd);
      await box.press("Control+Enter");
      assert(!(await child.locator("#navigator").isVisible()));
      assert(!(await child.locator("#dialog").isVisible()));
      assert.equal(new URL(child.url()).searchParams.get("thread"), primary);
    }
    await child.locator("#find-prompt").click();
    await child.locator("#navigator-search").fill("Find this prompt");
    await child
      .locator("#navigator-list")
      .getByRole("option")
      .first()
      .waitFor();
    await child.locator("#navigator-search").press("Escape");
    await child.locator("#navigator").waitFor({ state: "hidden" });
    await box.fill("/diff");
    await box.press("Control+Enter");
    const diff = child.getByRole("dialog", { name: "Session diff" });
    await diff.waitFor();
    await child.goBack();
    await diff.waitFor({ state: "hidden" });
    await box.fill("Restored child draft");
    await child.locator("#show-diff").click();
    await diff.waitFor();
    await child.reload();
    await diff.waitFor();
    await child.keyboard.press("Escape");
    await diff.waitFor({ state: "hidden" });
    assert.equal(new URL(child.url()).searchParams.get("view"), "session");
    assert.equal(await box.inputValue(), "Restored child draft");
    await hidden(child, [
      "catalog",
      "back",
      "switch-session",
      "parent-session",
    ]);
    const lastPeer = [...srv.peers.keys()].at(-1);
    for (const peer of new Set([ws, lastPeer])) {
      const calls = srv.peers.get(peer);
      const invalid = calls.filter(
        (x) =>
          catalogCalls.has(x.method) ||
          [
            "thread/start",
            "thread/fork",
            "thread/archive",
            "turn/start",
          ].includes(x.method) ||
          x.params?.threadId === other,
      );
      assert.deepEqual(invalid, []);
    }
    srv.archive(lastPeer);
    await child
      .locator("#session-window-heading")
      .getByText("Session unavailable", { exact: true })
      .waitFor();
    assert.equal(new URL(child.url()).searchParams.get("thread"), primary);
    await hidden(child, ["catalog", "switch-session", "new-session"]);
    assert(!(await box.isVisible()) || (await box.isDisabled()));
    assert(!(await rename.isVisible()) || (await rename.isDisabled()));
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
}
async function mobile(b) {
  const ctx = await b.newContext({
    viewport: { width: 320, height: 700 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    await fixture([primary])(ctx);
    const p = await ctx.newPage();
    await p.goto(origin + "/#token=test");
    await p.locator(`[data-thread-id="${primary}"]`).tap();
    await p.locator("#message:enabled").waitFor();
    assert(!(await launch(p).isVisible()));
  } finally {
    await ctx.close();
  }
}
async function invalidLink(browser) {
  const ctx = await browser.newContext();
  try {
    const calls = [];
    await fixture([primary], ({ method }) => {
      calls.push(method);
      return false;
    })(ctx);
    const page = await ctx.newPage();
    for (const query of ["view=session", "view=session&thread=bad-id"]) {
      await page.goto(`${origin}/?${query}#token=test`);
      await page
        .getByRole("heading", { name: "Session unavailable", exact: true })
        .waitFor();
      await hidden(page, [
        "catalog",
        "conversation",
        "new-session",
        "switch-session",
      ]);
    }
    assert.deepEqual(calls, []);
  } finally {
    await ctx.close();
  }
}
async function openCatalogTab(browser, phone, secure) {
  const ctx = await browser.newContext({
    viewport: { width: phone ? 320 : 1360, height: 800 },
    hasTouch: phone,
    isMobile: phone,
  });
  const base = secure ? "https://sessions.example.test" : origin;
  const ids = Array.from(
    { length: 24 },
    (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
  );
  const target = ids[17],
    sibling = ids[16];
  try {
    await ctx.addInitScript(() => {
      window.arrivedWithFragment = !!new URLSearchParams(
        location.hash.slice(1),
      ).get("token");
      if (location.protocol === "https:")
        sessionStorage.setItem("codex-web-token", "fixture");
    });
    const host = server();
    await fixture(ids, (q) => host.handle(q), base)(ctx);
    const main = await ctx.newPage();
    const use = (el) => (phone ? el.tap() : el.press("Enter"));
    const row = (id) => main.locator(`.session-row[data-thread-id="${id}"]`),
      menu = main.locator("#row-menu");
    const opener = menu.getByRole("menuitem", {
      name: "Open in new tab",
      exact: true,
    });
    const choose = (button) =>
      phone ? button.tap() : button.click({ modifiers: ["Control"] });
    async function menuForTarget() {
      if (phone) await main.locator(`#session-entry-${target} .row-more`).tap();
      else await row(target).press("Shift+F10");
      await menu.waitFor();
    }
    const parentState = () =>
      main.evaluate(
        (id) => ({
          url: location.href,
          query: document.getElementById("query").value,
          scroll: document.getElementById("catalog").scrollTop,
          selected: [
            ...document.querySelectorAll(".session-row[data-selected]"),
          ].map((r) => r.dataset.threadId),
          draft: sessionStorage.getItem(`codex-draft:${id}`),
        }),
        primary,
      );
    await main.goto(
      `${base}/?thread=${primary}${secure ? "" : "#token=fixture"}`,
    );
    await main
      .locator("#message:enabled")
      .fill("Leave this draft in the original tab");
    if (phone) await use(main.locator("#back"));
    await main.locator("#query").fill("Fixture");
    if (phone) await use(main.locator("#select-sessions"));
    await choose(row(target));
    await choose(row(sibling));
    await menuForTarget();
    assert(
      await opener.isHidden(),
      "A multi-session action must not open a batch of tabs",
    );
    await main.keyboard.press("Escape");
    await choose(row(sibling));
    await menuForTarget();
    assert(
      await opener.isVisible(),
      "A single session should offer Open in new tab",
    );
    const before = await parentState();
    assert(before.scroll > 0);
    assert.deepEqual(before.selected, [target]);
    assert.equal(before.draft, "Leave this draft in the original tab");
    async function detached(activate, id) {
      const [child] = await Promise.all([ctx.waitForEvent("page"), activate()]);
      await child
        .locator("#messages")
        .getByText("Other response", { exact: true })
        .waitFor();
      const url = new URL(child.url());
      assert.equal(url.origin, base);
      assert.deepEqual([...url.searchParams].sort(), [
        ["thread", id],
        ["view", "session"],
      ]);
      assert.equal(url.hash, "");
      assert.equal(
        await child.evaluate(() => window.arrivedWithFragment),
        !secure,
      );
      assert.equal(await child.evaluate(() => window.opener), null);
      assert(await child.locator("#catalog").isHidden());
      assert.equal(await child.locator("#message").inputValue(), "");
      return child;
    }
    const child = await detached(() => use(opener), target);
    assert.deepEqual(await parentState(), before);
    assert.equal(ctx.pages().length, 2);
    assert.deepEqual(
      [...host.peers.values()].map((calls) =>
        calls
          .filter((x) => x.method === "thread/resume")
          .map((x) => x.params.threadId),
      ),
      [[primary], [target]],
    );
    if (!phone) {
      await child.close();
      await main.bringToFront();
      await choose(row(sibling));
      const original = await parentState();
      assert.equal(original.selected.length, 2);
      const entry = main.locator(`#session-entry-${sibling}`);
      for (const control of [".row-pin", ".row-more"])
        await entry.locator(control).click({ button: "middle" });
      assert.equal(ctx.pages().length, 1);
      const [tab] = await Promise.all([
        ctx.waitForEvent("page", { timeout: 5000 }),
        row(sibling).locator(".row-title > bdi").click({ button: "middle" }),
      ]);
      await tab
        .locator("#messages")
        .getByText("Other response", { exact: true })
        .waitFor();
      const destination = new URL(tab.url());
      assert.equal(destination.origin, base);
      assert.deepEqual([...destination.searchParams].sort(), [
        ["thread", sibling],
        ["view", "session"],
      ]);
      assert.equal(await tab.evaluate(() => window.opener), null);
      assert.equal(
        await tab.evaluate(() => window.arrivedWithFragment),
        !secure,
      );
      assert.deepEqual(await parentState(), original);
      assert.equal(ctx.pages().length, 2);
      await tab.close();
    } else await child.close();
    await main.bringToFront();
    await use(main.locator("#clear-session-selection"));
    if (phone) {
      await main.locator(`#session-entry-${target} .row-more`).tap();
      await use(main.getByRole("menuitem", { name: "Preview session", exact: true }));
    } else await row(target).press("p");
    const preview = main.locator("#catalog-preview");
    const primaryAction = preview.getByRole("button", { name: "Open session", exact: true });
    const newTab = preview.getByRole("button", { name: "Open in new tab", exact: true });
    await preview.waitFor();
    const title = await main.locator("#catalog-preview-title").textContent();
    const position = await main.locator("#catalog-preview-position").textContent();
    const parent = await parentState();
    const takeAction = phone ? () => newTab.tap()
      : secure ? () => primaryAction.click({ button: "middle" })
      : () => primaryAction.click({ modifiers: ["Control"] });
    const independent = await detached(takeAction, target);
    assert(await preview.isVisible());
    assert.equal(await main.locator("#catalog-preview-title").textContent(), title);
    assert.equal(await main.locator("#catalog-preview-position").textContent(), position);
    assert.deepEqual(await parentState(), parent);
    await independent.close();
    await main.bringToFront();

    await newTab.focus();
    await main.keyboard.down("Space");
    await main.keyboard.press("ArrowRight");
    await main.keyboard.up("Space");
    assert.notEqual(await main.locator("#catalog-preview-position").textContent(), position);
    assert(await preview.isVisible());
    assert.equal(ctx.pages().length, 1);
    if (!phone) {
      await main.keyboard.press("ArrowLeft");
      const keyTab = await detached(() => primaryAction.press("Meta+Enter"), target);
      assert(await preview.isVisible());
      assert.deepEqual(await parentState(), parent);
      await keyTab.close();
      await main.bringToFront();
      await newTab.focus();
      await main.keyboard.down("Space");
      const ownerPeer = [...host.peers.keys()][0];
      ownerPeer.send(JSON.stringify({ method: "account/updated", params: {} }));
      await preview.waitFor({ state: "hidden" });
      await main.keyboard.up("Space");
      assert.equal(ctx.pages().length, 1);
    }
  } finally {
    await ctx.close();
  }
}
if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const b = await engine.launch(
      engine === chromium
        ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
        : {},
    );
    try {
      if (engine === chromium) {
        await verify(b);
        await mobile(b);
        await invalidLink(b);
      }
      for (const phone of [false, true])
        for (const secure of [false, true])
          await openCatalogTab(b, phone, secure);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
