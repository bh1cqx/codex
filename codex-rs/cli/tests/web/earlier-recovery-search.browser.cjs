const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");
const uuid = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const owner = uuid(1),
  forkId = uuid(2);
const blocked = {
  message:
    '{"error":{"code":"conversation_blocked","message":"this conversation cannot be continued","param":null}}',
};
function makeHistory() {
  const turns = Array.from({ length: 38 }, (_, i) => ({
    id: uuid(100 + i),
    status: "completed",
    itemsView: "full",
    startedAt: 1740000000 + i,
    items: [
      {
        id: "p-" + i,
        type: "userMessage",
        content: [{ type: "text", text: "Ordinary question " + i }],
      },
    ],
  }));
  for (const i of [3, 27, 34])
    turns[i].items[0].content[0].text = "Shared label " + i;
  turns[4].items.push({
    id: "command-output",
    type: "commandExecution",
    status: "completed",
    command: "read report",
    exitCode: 0,
    aggregatedOutput: "Earlier compiler output",
  });
  for (const i of [12, 37]) {
    turns[i].status = "failed";
    turns[i].error = blocked;
  }
  return turns;
}
async function test(browser, width, scenario) {
  const touch = width < 500,
    page = await browser.newPage({
      viewport: { width, height: 760 },
      hasTouch: touch,
      isMobile: touch,
    });
  page.setDefaultTimeout(9000);
  const history = makeHistory(),
    sessions = new Map([[owner, history]]),
    reads = [],
    pages = [],
    writes = [],
    errors = [];
  let socket,
    holdAt = null,
    invalid = 0,
    hold = null;
  const hit = (el) => (touch ? el.tap() : el.press("Enter"));
  const thread = (id) => ({
    id,
    name: id === owner ? "Build review" : "Earlier review",
    source: "cli",
    cwd: "/project",
    historyMode: "paginated",
    ephemeral: false,
    canAcceptDirectInput: true,
    status: { type: "idle" },
  });
  function list(id, n, cursor, view) {
    const rows = sessions.get(id) || [],
      end = cursor == null ? rows.length : Number(cursor.split("/")[1]);
    const start = Math.max(0, end - n);
    const data = rows
      .slice(start, end)
      .toReversed()
      .map((turn) =>
        view === "notLoaded" ? { ...turn, items: [], itemsView: view } : turn,
      );
    return { data, nextCursor: start ? "before/" + start : null };
  }
  try {
    await fixture([owner], ({ id, method, params, peer }) => {
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") {
        socket = peer;
        reply({ userAgent: "codex/0.177.4" });
      } else if (method === "thread/read" || method === "thread/resume")
        reply({
          thread: thread(params.threadId),
          initialTurnsPage: list(params.threadId, 8, null, "full"),
        });
      else if (method === "thread/turns/list") {
        const data = list(
          params.threadId,
          params.limit || 8,
          params.cursor,
          params.itemsView,
        );
        pages.push({ view: params.itemsView, ids: data.data.map(turn => turn.id) });
        if (
          params.cursor &&
          params.itemsView === "full" &&
          params.limit === 8
        ) {
          reads.push(params.cursor);
          if (holdAt === params.cursor) {
            holdAt = null;
            hold = () => reply(data);
            return true;
          }
          if (invalid === 2) {
            invalid--;
            peer.send(
              JSON.stringify({
                id,
                error: { code: -32000, message: "History read interrupted" },
              }),
            );
            return true;
          }
          if (invalid === 1) {
            invalid--;
            data.nextCursor = params.cursor;
          }
        }
        reply(data);
      } else if (method === "thread/items/list") {
        const turn = sessions
          .get(params.threadId)
          ?.find((t) => t.id === params.turnId);
        reply({
          data: (turn?.items || []).toReversed().map((item) => ({ item })),
          nextCursor: null,
        });
      } else if (method === "thread/fork" || method === "web/thread/revert") {
        writes.push({ method, params });
        const pos = history.findIndex((t) => t.id === params.beforeTurnId);
        assert(pos >= 0 && params.threadId === owner);
        if (method === "thread/fork") {
          sessions.set(forkId, history.slice(0, pos));
          reply({ thread: thread(forkId) });
        } else {
          sessions.set(owner, history.slice(0, pos));
          reply({ threadId: owner, beforeTurnId: params.beforeTurnId });
          peer.send(
            JSON.stringify({
              method: "thread/reverted",
              params: { threadId: owner },
            }),
          );
        }
      } else if (
        ["thread/start", "turn/start", "turn/steer"].includes(method)
      ) {
        writes.push({ method, params });
        reply({});
      } else return false;
      return true;
    })(page);
    page.on("pageerror", (e) => errors.push(e.name));
    const url = new URL(origin);
    url.searchParams.set("thread", owner);
    if (scenario === "cutoff")
      url.searchParams.set("focusTurn", history[12].id);
    url.hash = "token=test";
    await page.goto(url.toString());
    if (scenario === "cutoff")
      await expect(
        page.locator('[data-turn-start="' + history[12].id + '"]'),
      ).toBeFocused();
    const recover = page
      .getByRole("button", { name: "Review history and recover…" })
      .first();
    await expect(recover).toBeVisible();
    await hit(recover);
    const dialog = page.getByRole("dialog", {
        name: "Recover blocked conversation",
      }),
      field = dialog.getByRole("searchbox"),
      sel = dialog.getByLabel("First turn to exclude"),
      search = dialog.getByRole("button", {
        name: "Search earlier turns",
        exact: true,
      }),
      stop = dialog.getByRole("button", { name: "Stop search", exact: true }),
      status = dialog.getByRole("status");
    const mounted = () => page.locator("#messages [data-turn-start]").count(),
      before = await mounted();
    await expect(sel).toHaveValue(history[scenario === "cutoff" ? 12 : 37].id);
    if (scenario === "account") {
      await field.fill("compiler output");
      holdAt = "before/30";
      await hit(search);
      await expect.poll(() => typeof hold).toBe("function");
      socket.send(JSON.stringify({ method: "account/updated", params: {} }));
      await expect(dialog).toBeHidden();
      hold();
      await page.evaluate(
        () =>
          new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          ),
      );
      assert.deepEqual(reads, ["before/30"]);
      assert.deepEqual(writes, []);
    } else if (scenario === "change" || scenario === "close") {
      await field.fill("compiler output");
      holdAt = "before/30";
      await hit(search);
      await expect.poll(() => typeof hold).toBe("function");
      if (scenario === "close") {
        await hit(dialog.getByRole("button", { name: "Cancel" }));
        hold();
        await expect(dialog).toBeHidden();
        await hit(recover);
        await expect(sel).toHaveValue(history[37].id);
        assert.equal(reads.length, 1);
      } else {
        await field.fill("shared label");
        await expect(sel).toHaveValue(history[34].id);
        await hit(search);
        await expect(sel.locator("option")).toHaveCount(2);
        hold();
        await expect(sel).toHaveValue(history[34].id);
        await sel.selectOption(history[27].id);
        await field.fill("");
        await expect(sel).toHaveValue(history[27].id);
        assert.equal(await mounted(), before);
        await hit(
          dialog.getByRole("button", {
            name: "View full turn in conversation",
          }),
        );
        await expect(
          page.locator('[data-turn-start="' + history[27].id + '"]'),
        ).toBeFocused();
        assert.equal(reads.length, 2);
      }
    } else if (scenario === "cutoff") {
      await field.fill("shared label");
      await expect(sel.locator("option")).toHaveCount(0);
      pages.length = 0;
      await hit(search);
      await expect(sel).toHaveValue(history[3].id);
      await expect(sel.locator("option")).toHaveCount(1);
      await expect(search).toBeHidden();
      assert.equal(await mounted(), before);
      const bodies = pages.filter(page => page.view === "full").flatMap(page => page.ids);
      assert(bodies.includes(history[3].id));
      assert(bodies.every(id => history.findIndex(turn => turn.id === id) < 12),
        "Searching before a reported failure must skip later saved bodies.");
    } else if (scenario === "retry") {
      await field.fill("absent content");
      invalid = 2;
      await hit(search);
      await expect(status).toContainText("History read interrupted");
      await hit(search);
      await expect(status).toContainText("repeated history cursor");
      await hit(search);
      await expect(status).toContainText("Reached the beginning");
      await expect(search).toBeHidden();
      assert.equal(await mounted(), before);
    } else {
      await field.fill("compiler output");
      await expect(sel.locator("option")).toHaveCount(0);
      holdAt = "before/22";
      await hit(search);
      await expect.poll(() => typeof hold).toBe("function");
      await hit(stop);
      await expect(status).toContainText(
        "Search stopped after 8 earlier turns",
      );
      hold();
      await expect(sel.locator("option")).toHaveCount(0);
      await expect(field).toHaveValue("compiler output");
      assert.equal(await mounted(), before);
      await hit(search);
      await expect(sel).toHaveValue(history[4].id);
      await expect(dialog.locator(".recovery-preview mark")).toHaveText(
        /compiler output/i,
      );
      const items = dialog.getByRole("checkbox", { name: "Show only matching items (1 of 2)" });
      const preview = dialog.locator(".recovery-preview");
      await expect(items).toBeChecked();
      await expect(preview.locator("strong:visible")).toHaveText(["Command", "Turn ID"]);
      if (touch) await items.tap();
      else await items.press("Space");
      await expect(preview).toContainText("Ordinary question 4", { useInnerText: true });
      await expect(sel).toHaveValue(history[4].id);
      assert.deepEqual(reads, [
        "before/30",
        "before/22",
        "before/22",
        "before/14",
        "before/6",
      ]);
      assert.equal(await mounted(), before);
      if (scenario === "fork") {
        await hit(
          dialog.getByRole("button", { name: "Fork before this turn" }),
        );
        await expect
          .poll(() => new URL(page.url()).searchParams.get("thread"))
          .toBe(forkId);
        assert.equal(sessions.get(forkId).length, 4);
        assert.equal(sessions.get(owner).length, 38);
      } else {
        const fullPagesBeforeConfirmation = pages.filter(
          (page) => page.view === "full",
        ).length;
        await hit(
          dialog.getByRole("button", { name: "Roll back before this turn…" }),
        );
        const confirm = page.getByRole("dialog", {
          name: "Roll back session?",
        });
        await expect(confirm.locator(".checkpoint-quote")).toContainText(
          "Ordinary question 4",
        );
        await expect(confirm).toContainText("this turn and 33 later turns");
        await expect(confirm).toContainText("31 of those later turns completed.");
        assert.equal(
          pages.filter((page) => page.view === "full").length,
          fullPagesBeforeConfirmation,
        );
        assert.deepEqual(writes, []);
        await hit(
          confirm.getByRole("button", {
            name: "Roll back session",
            exact: true,
          }),
        );
        await expect.poll(() => writes.length).toBe(1);
        assert.equal(sessions.get(owner).length, 4);
      }
      assert.equal(writes.length, 1);
      assert.equal(writes[0].params.beforeTurnId, history[4].id);
    }
    if (!["fork", "rollback"].includes(scenario)) assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const width of [1200, 390])
      for (const scenario of [
        "fork",
        "rollback",
        "change",
        "close",
        "retry",
        "cutoff",
        "account",
      ])
        await test(b, width, scenario);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
