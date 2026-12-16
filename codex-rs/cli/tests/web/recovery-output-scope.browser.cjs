const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1280, height: 800 }, isMobile: touch, hasTouch: touch,
  });
  const uuid = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
  const threadId = uuid(1);
  const thread = { id: threadId, name: "Report notes", cwd: "/project", historyMode: "paginated", status: { type: "idle" } };
  const turns = Array.from({ length: 5 }, (_, i) => ({
    id: uuid(10 + i), status: i === 2 ? "failed" : "completed", itemsView: "full",
    ...(i === 2 && { error: { message: '{"error":{"code":"conversation_blocked","param":null,"message":"this conversation cannot be continued"}}' } }),
    items: [
      { type: "userMessage", id: "prompt-" + i, content: [{ type: "text", text: "Review section " + i }] },
      { type: "commandExecution", id: "report-" + i, command: "read report", status: "completed", exitCode: 0,
        completedAtMs: 1000, commandActions: [], aggregatedOutput: null, webOutputDeferred: true, webOutputTail: "End." },
    ],
  }));
  const reads = [], pending = [], writes = [];
  const hit = (el) => touch ? el.tap() : el.click();
  try {
    const healthyId = uuid(2);
    await fixture([threadId, healthyId], ({ id, method, params, peer }) => {
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "codex/0.178.0" });
      else if (["thread/resume", "thread/read", "thread/turns/list"].includes(method)) {
        const data = params.threadId === healthyId
          ? turns.map(turn => ({ ...turn, status: "completed", error: null })).toReversed()
          : turns.toReversed();
        const page = { data, nextCursor: null };
        send(method === "thread/turns/list" ? page : { thread: { ...thread, id: params.threadId }, initialTurnsPage: page });
      }
      else if (method === "thread/items/read") {
        const i = turns.findIndex((turn) => turn.id === params.turnId);
        assert.deepEqual(params.itemIds, ["report-" + i]);
        reads.push(i);
        pending.push({
          fail: () => peer.send(JSON.stringify({ id, error: { code: -32000, message: "Report " + i + " is temporarily unavailable." } })),
          done: () => send({ data: [{ turnId: turns[i].id, item: { ...turns[i].items[1], aggregatedOutput: "Saved detail " + i } }] }),
        });
      } else if (["thread/fork", "web/thread/revert", "thread/start", "turn/start", "turn/steer"].includes(method)) {
        writes.push(method);
        send({});
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + threadId + "#token=test");
    await hit(page.getByRole("button", { name: "Review history and recover…", exact: true }));
    const dialog = page.getByRole("dialog", { name: "Recover blocked conversation" });
    const select = dialog.getByLabel("First turn to exclude"), search = dialog.getByRole("searchbox");
    const preview = dialog.locator(".recovery-preview"), retry = dialog.getByRole("button", { name: "Retry saved output" });
    await expect(select).toHaveValue(turns[2].id);
    await expect.poll(() => reads).toEqual([2]);
    await select.selectOption(turns[1].id);
    pending.shift().fail();
    await expect.poll(() => reads).toEqual([2, 1]);
    pending.shift().done();
    await expect(preview).toContainText("Saved detail 1");
    await expect(retry).toBeHidden();
    await select.selectOption(turns[2].id);
    await expect(dialog.getByRole("status")).toContainText("Report 2 is temporarily unavailable.");
    await hit(retry);
    await expect.poll(() => reads).toEqual([2, 1, 2]);
    pending.shift().done();
    await expect(preview).toContainText("Saved detail 2");
    await search.fill("Saved detail 0");
    await expect.poll(() => reads).toEqual([2, 1, 2, 0]);
    pending.shift().done();
    await expect(select).toHaveValue(turns[0].id);
    await expect(preview.locator("mark")).toHaveText("Saved detail 0");
    await search.fill("Saved detail 4");
    await expect(dialog.getByRole("status")).toContainText("No loaded turns match.");
    await expect(select.locator("option")).toHaveCount(0);
    assert.deepEqual(reads, [2, 1, 2, 0]);
    await hit(dialog.getByRole("button", { name: "Cancel", exact: true }));
    await page.goto(origin + "/?thread=" + healthyId + "#token=test");
    await hit(page.getByRole("button", { name: "Session actions", exact: true }));
    await hit(page.getByRole("menuitem", { name: "Review recovery points…", exact: true }));
    const generic = page.getByRole("dialog", { name: "Review recovery points", exact: true });
    const boundary = generic.getByLabel("First turn to exclude");
    await expect(boundary).toHaveValue(turns[4].id);
    await expect.poll(() => reads).toEqual([2, 1, 2, 0, 4]);
    pending.shift().done();
    await expect(generic.locator(".recovery-preview")).toContainText("Saved detail 4");
    const query = generic.getByRole("searchbox");
    await query.fill("Saved detail 3");
    await expect.poll(() => reads).toEqual([2, 1, 2, 0, 4, 3]);
    await query.fill("");
    await boundary.selectOption(turns[4].id);
    pending.shift().fail();
    await expect(generic.getByRole("status")).toContainText("A fork keeps the original session.");
    await expect(generic.getByRole("button", { name: "Retry saved output" })).toBeHidden();
    await expect(generic.locator(".recovery-preview")).toContainText("Saved detail 4");
    assert.deepEqual(writes, []);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const touch of [false, true]) await check(browser, touch);
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
