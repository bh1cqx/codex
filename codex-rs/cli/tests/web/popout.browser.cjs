// Run with Playwright installed. The child is opened by a desktop click in a separate browsing context.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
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
      "Background commands",
    ]);
    assert.equal(await child.locator("dialog[open]").count(), 0);
    await child.keyboard.press("Escape");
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
if (require.main === module)
  (async () => {
    const b = await chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    try {
      await verify(b);
      await mobile(b);
      await invalidLink(b);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
