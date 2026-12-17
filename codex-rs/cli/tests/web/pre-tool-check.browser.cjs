const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, width) {
  const touch = width === 320;
  const ctx = await browser.newContext({
    viewport: { width, height: 760 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    const threadId = "00000000-0000-4000-8000-000000000009",
      turnId = "inspection";
    const turn = {
      id: turnId,
      status: "inProgress",
      items: [
        {
          type: "userMessage",
          id: "prompt",
          content: [{ type: "text", text: "Read the sample." }],
        },
      ],
    };
    let peer;
    await fixture([threadId], (rpc) => {
      if (rpc.method !== "thread/resume") return false;
      peer = rpc.peer;
      peer.send(
        JSON.stringify({
          id: rpc.id,
          result: {
            thread: {
              id: threadId,
              name: "Sample",
              cwd: "/example",
              status: { type: "active" },
            },
            initialTurnsPage: { data: [turn], nextCursor: null },
          },
        }),
      );
      return true;
    })(ctx);
    const page = await ctx.newPage(),
      errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(`${origin}/?thread=${threadId}#token=test`);
    const messages = page.locator("#messages");
    await messages.getByText("Read the sample.", { exact: true }).waitFor();
    const send = (method, params) =>
      peer.send(JSON.stringify({ method, params: { threadId, ...params } }));
    const notify = (method, id, status, entries, turn = turnId, statusMessage = "Sample verification") =>
      send(method, {
        turnId: turn,
        run: {
          id,
          eventName: "preToolUse",
          status,
          statusMessage,
          entries,
        },
      });
    const row = (id) =>
      messages.locator(
        `details[data-item-type="preToolCheck"][data-item-id="${id}"]`,
      );
    const open = async (el) => {
      const summary = el.locator(":scope > summary");
      if (touch) await summary.tap();
      else {
        await summary.focus();
        await summary.press("Enter");
      }
      assert(await el.evaluate((n) => n.open));
    };
    notify("hook/started", "first", "running", []);
    await row("first")
      .locator("summary")
      .getByText("Running", { exact: true })
      .waitFor();
    const current = page.locator("#turn-state-label");
    const initial = current.getByText("Pre-tool check · Sample verification", { exact: true });
    await initial.waitFor();
    notify("hook/started", "wide", "running", [], turnId, "W".repeat(180));
    await page.waitForFunction(() => document.querySelector("#turn-state-label").textContent.endsWith("…"));
    const layout = await current.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const bar = el.parentElement.getBoundingClientRect();
      return { length: el.textContent.length, left: r.left, right: r.right, height: r.height,
        barLeft: bar.left, barRight: bar.right, viewport: innerWidth, page: document.documentElement.scrollWidth };
    });
    assert.equal(layout.length, 88);
    assert(layout.height < 32 && layout.left >= layout.barLeft - 1 && layout.right <= layout.barRight + 1);
    assert(layout.page <= layout.viewport + 1);
    notify("hook/completed", "wide", "completed", []);
    await initial.waitFor();
    const prefix = "Pre-tool check · ";
    const name = "w".repeat(86 - prefix.length);
    notify("hook/started", "unicode", "running", [], turnId, name + "👩🏽‍💻" + "x".repeat(40));
    await current.getByText(prefix + name + "…", { exact: true }).waitFor();
    assert.equal(await current.getAttribute("title"), prefix + name + "…");
    notify("hook/completed", "unicode", "completed", []);
    await initial.waitFor();
    const entries = [
      { kind: "error", text: "Sample verifier exited with code 1." },
      { kind: "feedback", text: "Reject <b>sample</b> before execution." },
    ];
    notify("hook/completed", "first", "blocked", entries);
    notify("hook/completed", "first", "blocked", entries);
    notify("hook/started", "first", "running", []);
    const blocked = row("first");
    await blocked
      .locator("summary")
      .getByText("Tool blocked", { exact: true })
      .waitFor();
    assert.equal(await blocked.count(), 1);
    assert(!(await current.textContent()).includes("Sample verification"));
    await open(blocked);
    const detail = blocked.locator(".tool-content");
    await detail.getByText(entries[1].text, { exact: true }).waitFor();
    await detail.getByText(entries[0].text, { exact: true }).waitFor();
    assert.equal(await detail.locator("b,button").count(), 0);
    send("item/completed", {
      turnId,
      item: {
        id: "reply",
        type: "agentMessage",
        text: "Another step.",
        phase: "commentary",
      },
    });
    await messages.getByText("Another step.", { exact: true }).waitFor();
    notify("hook/completed", "second", "failed", [
      { kind: "error", text: "Optional check timed out." },
    ]);
    const failed = row("second");
    await failed
      .locator("summary")
      .getByText("Check failed", { exact: true })
      .waitFor();
    await open(failed);
    await failed
      .locator(".tool-content")
      .getByText("Optional check timed out.", { exact: true })
      .waitFor();
    notify(
      "hook/completed",
      "session",
      "blocked",
      [{ kind: "feedback", text: "Session check stopped the tool." }],
      null,
    );
    const session = row("session");
    await session
      .locator("summary")
      .getByText("Session pre-tool check", { exact: true })
      .waitFor();
    assert.equal(await session.getAttribute("data-turn-id"), null);
    assert.equal(await blocked.getAttribute("data-turn-id"), turnId);
    assert.equal(await page.locator("#requests > *").count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
}
if (require.main === module)
  (async () => {
    const browser = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      for (const width of [1360, 320]) await verify(browser, width);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
module.exports = { verify };
