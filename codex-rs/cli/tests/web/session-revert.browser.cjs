const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000001";
const turnId = (n) => `00000000-0000-4000-8001-${String(n).padStart(12, "0")}`;
const question = (id, text) => ({
  id,
  type: "userMessage",
  content: [{ type: "text", text }],
});
function sampleTurn(n, text) {
  return {
    id: turnId(n),
    status: "completed",
    itemsView: "full",
    items: [
      question(`question-${n}`, text),
      {
        id: `answer-${n}`,
        type: "agentMessage",
        phase: "final_answer",
        text: `Reply ${n}.`,
      },
    ],
  };
}
async function verify(browser, width) {
  const phone = width === 320;
  const ctx = await browser.newContext({
    viewport: { width, height: 780 },
    isMobile: phone,
    hasTouch: phone,
  });
  const turns = [
    sampleTurn(1, "Earlier question"),
    sampleTurn(2, "Checkpoint question"),
    sampleTurn(3, "Latest question"),
  ];
  turns[1].startedAt = Date.UTC(2026, 6, 2, 6, 30) / 1000;
  turns[1].items.splice(
    1,
    0,
    question("steer", "Follow-up within the same turn"),
  );
  const thread = {
    id: threadId,
    name: "Sample review",
    source: "cli",
    cwd: "/sample",
    historyMode: "paginated",
    canAcceptDirectInput: true,
    ephemeral: false,
    status: { type: "idle" },
  };
  const peers = new Set(),
    calls = [],
    errors = [],
    menuCalls = [];
  const broadcast = (method, params) => {
    for (const peer of peers) peer.send(JSON.stringify({ method, params }));
  };
  const submitted = Promise.withResolvers();
  const earlier = Promise.withResolvers();
  const readRetained = Promise.withResolvers();
  const retained = Promise.withResolvers();
  const waiting = new Set();
  async function open(paginate = false) {
    const page = await ctx.newPage();
    page.setDefaultTimeout(5000);
    page.on("pageerror", (e) => errors.push(e.message));
    await fixture([threadId], ({ peer, id, method, params }) => {
      if (!peers.has(peer)) {
        peers.add(peer);
        peer.onClose(() => peers.delete(peer));
      }
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize")
        reply({ userAgent: "codex/0.174.0", codexHome: "/sample/profile" });
      else if (method === "thread/resume" || method === "thread/read") {
        const partial = paginate && method === "thread/resume";
        if (partial) paginate = false;
        const answer = {
          thread,
          initialTurnsPage: partial
            ? { data: [turns.at(-1)], nextCursor: "older" }
            : { data: [...turns].reverse(), nextCursor: null },
        };
        if (method === "thread/resume" && calls.length) {
          waiting.add(peer);
          if (waiting.size === 2) readRetained.resolve();
          retained.promise.then(() => reply(answer));
        } else reply(answer);
      } else if (method === "thread/turns/list" && params.cursor === "older") {
        earlier.resolve(() =>
          reply({ data: [...turns].slice(0, -1).reverse(), nextCursor: null }),
        );
      } else if (method === "thread/turns/list")
        reply({ data: [...turns].reverse(), nextCursor: null });
      else if (method === "thread/fork" || method === "thread/archive") {
        menuCalls.push(method);
        reply({});
      } else if (method === "web/thread/revert") {
        calls.push(params);
        const index = turns.findIndex((t) => t.id === params.beforeTurnId);
        assert.equal(params.threadId, threadId);
        assert.equal(params.expectedLatestTurnId, turns.at(-1).id);
        assert(index >= 0);
        turns.splice(index);
        const ack = () =>
          reply({ threadId, beforeTurnId: params.beforeTurnId });
        const note = () => broadcast("thread/reverted", { threadId });
        if (phone) {
          ack();
          submitted.resolve(note);
        } else {
          note();
          submitted.resolve(ack);
        }
      } else if (method === "turn/start" || method === "thread/revert")
        throw Error(`Unexpected ${method}`);
      else return false;
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${threadId}#token=test`);
    await page.locator("article.user").first().waitFor();
    return page;
  }
  try {
    const page = await open(true),
      observer = await open();
    const hit = async (el) => (phone ? el.tap() : el.press("Enter"));
    const article = (page, id) =>
      page.locator(`article.user[data-item-id="${id}"]`);
    const action = (article) =>
      article.getByRole("button", {
        name: "Roll back to before this prompt",
        exact: true,
      });
    const dialog = page.getByRole("dialog", {
      name: "Roll back session?",
      exact: true,
    });
    const confirm = dialog.getByRole("button", {
      name: "Roll back session",
      exact: true,
    });
    const field = page.locator("#message");
    await action(article(page, "question-3")).waitFor();
    const menuButton = page.locator("#thread-actions");
    const menu = page.locator("#thread-actions-menu");
    const setStatus = (status) => {
      thread.status = status;
      broadcast("thread/status/changed", { threadId, status });
    };
    await hit(menuButton);
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowUp");
    const revert = menu.locator('[data-action="revert"]:focus');
    await revert.waitFor();
    const touch =
      phone && browser.browserType() === chromium
        ? await ctx.newCDPSession(page)
        : null;
    if (touch) {
      const box = await revert.boundingBox();
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
      });
    }
    setStatus({ type: "active", activeFlags: ["waitingOnUserInput"] });
    const neighbor = menu.locator('[data-action="fork"]:focus');
    await neighbor.waitFor();
    assert(
      await neighbor.evaluate((button) => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return button.contains(
          document.elementFromPoint(x + width / 2, y + height / 2),
        );
      }),
      "The newly focused command must be in view",
    );
    if (touch)
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
    await page.keyboard.press("ArrowDown");
    await menu.locator('[data-action="archive"]:focus').waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#thread-actions:focus").waitFor();
    assert.equal(calls.length, 0);
    assert.deepEqual(menuCalls, []);
    setStatus({ type: "idle" });
    await action(article(page, "question-3")).waitFor();
    await hit(menuButton);
    await hit(page.locator('#thread-actions-menu [data-action="revert"]'));
    const picker = page.locator("#checkpoint-turn");
    await picker.waitFor();
    assert.equal(await picker.inputValue(), turnId(3));
    assert.equal(await picker.locator("option").count(), 1);
    (await earlier.promise)();
    await picker
      .locator(`option[value="${turnId(1)}"]`)
      .waitFor({ state: "attached" });
    assert.equal(await picker.inputValue(), turnId(3));
    assert(
      !(await page
        .getByRole("button", { name: "Load earlier turns", exact: true })
        .isVisible()),
    );
    await article(page, "steer").waitFor({ state: "attached" });
    assert.equal(await action(article(page, "steer")).count(), 0);
    assert.deepEqual(
      await picker
        .locator("option")
        .evaluateAll((ns) => ns.map((n) => n.value)),
      [turnId(3), turnId(2), turnId(1)],
    );
    await picker.selectOption(turnId(2));
    if (browser.browserType() === chromium) {
      const cdp = touch ?? (await ctx.newCDPSession(page));
      for (const timezoneId of ["America/Los_Angeles", "Asia/Tokyo"]) {
        await cdp.send("Emulation.setTimezoneOverride", { timezoneId });
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await page.waitForFunction(
          ({ id, at }) => {
            const choice =
              document.querySelector("#checkpoint-turn")?.selectedOptions[0];
            return (
              choice?.value === id &&
              choice.textContent.includes(new Date(at * 1000).toLocaleString())
            );
          },
          { id: turnId(2), at: turns[1].startedAt },
        );
      }
      assert.equal(calls.length, 0);
    }
    await hit(page.getByRole("button", { name: "Continue", exact: true }));
    await dialog.waitFor();
    assert(
      await dialog
        .getByRole("button", { name: "Cancel", exact: true })
        .evaluate((n) => n === document.activeElement),
    );
    const layout = await dialog.evaluate((n) => ({
      box: n.getBoundingClientRect().width,
      doc: document.documentElement.scrollWidth,
      v: innerWidth,
    }));
    assert(layout.box <= layout.v && layout.doc <= layout.v);
    await hit(dialog.getByRole("button", { name: "Cancel", exact: true }));
    await dialog.waitFor({ state: "hidden" });
    assert.equal(calls.length, 0);
    await field.fill("Existing draft");
    await hit(action(article(page, "question-2")));
    await dialog.waitFor();
    const append = dialog.getByRole("checkbox", {
      name: "Append this prompt to my draft",
      exact: true,
    });
    assert(!(await append.isChecked()));
    await append.check();
    await hit(confirm);
    await page.waitForFunction(
      () =>
        !document.getElementById("dialog").open ||
        document.querySelector("#dialog-actions button:disabled"),
    );
    (await submitted.promise)();
    await readRetained.promise;
    for (const tab of [page, observer]) {
      await tab.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
      assert(
        await article(tab, "question-1").isVisible(),
        "Retained prompt disappeared while reloading history",
      );
    }
    retained.resolve();
    await dialog.waitFor({ state: "hidden" });
    for (const tab of [page, observer]) {
      await article(tab, "question-2").waitFor({ state: "detached" });
      await article(tab, "question-1").waitFor();
      assert.equal(await tab.locator("article.user").count(), 1);
    }
    await page.waitForFunction(() =>
      document.getElementById("message").value.endsWith("Checkpoint question"),
    );
    assert((await field.inputValue()).startsWith("Existing draft"));
    assert.equal(await observer.locator("#message").inputValue(), "");
    assert.deepEqual(calls, [
      { threadId, beforeTurnId: turnId(2), expectedLatestTurnId: turnId(3) },
    ]);
    const updated = sampleTurn(4, "New turn");
    updated.status = "inProgress";
    turns.push(updated);
    broadcast("turn/started", { threadId, turn: updated });
    await page.locator("#turn-status").waitFor();
    assert(
      !(await action(article(page, "question-1")).isVisible()) ||
        !(await action(article(page, "question-1")).isEnabled()),
    );
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const width of [1360, 320]) await verify(browser, width);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
