const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const id = "00000000-0000-4000-8000-000000000001";
const retryId = "11111111-1111-4111-8111-111111111111";
const item = (id, text) => ({
  id,
  clientUserMessageId: id,
  input: [{ type: "text", text }],
});
async function verify(browser, touch) {
  const ctx = await browser.newContext({
    viewport: { width: touch ? 320 : 1360, height: 780 },
    hasTouch: touch,
    isMobile: touch,
  });
  try {
    let rows = [
      item("A", "First"),
      item(
        retryId,
        `[Codex stream retry ${retryId}]\nStop unless the local recovery hook admits this retry.`,
      ),
      item("B", "Second"),
      item("C", "Third"),
    ];
    rows[2].input.push({ type: "image", url: "data:image/png;base64,AA==" });
    const peers = new Set(),
      writes = [];
    const notify = () => {
      for (const peer of peers)
        peer.send(
          JSON.stringify({
            method: "thread/queue/changed",
            params: { threadId: id },
          }),
        );
    };
    await fixture([id], ({ peer, id: q, method, params }) => {
      if (!peers.has(peer)) {
        peers.add(peer);
        peer.onClose(() => peers.delete(peer));
      }
      let result;
      if (method === "thread/resume")
        result = {
          thread: {
            id,
            name: "Queue example",
            cwd: "/sample",
            status: { type: "active", activeFlags: [] },
            canAcceptDirectInput: true,
          },
          initialTurnsPage: {
            data: [{ id: "turn", status: "inProgress", items: [] }],
          },
        };
      else if (method === "thread/queue/list")
        result = { data: rows, nextCursor: null };
      else if (method === "thread/queue/reorder") {
        assert.deepEqual(Object.keys(params).sort(), [
          "queuedSubmissionIds",
          "threadId",
        ]);
        assert.equal(params.threadId, id);
        assert.deepEqual(
          [...params.queuedSubmissionIds].sort(),
          rows.map((x) => x.id).sort(),
        );
        writes.push(params.queuedSubmissionIds);
        rows = params.queuedSubmissionIds.map((key) =>
          rows.find((x) => x.id === key),
        );
        result = {};
      } else if (
        [
          "thread/queue/add",
          "thread/queue/delete",
          "turn/start",
          "turn/steer",
        ].includes(method)
      ) {
        throw Error("Unexpected queue mutation " + method);
      } else return false;
      peer.send(JSON.stringify({ id: q, result }));
      if (method === "thread/queue/reorder") notify();
      return true;
    })(ctx);
    const pages = await Promise.all([ctx.newPage(), ctx.newPage()]);
    const hit = async (el) => (touch ? el.tap() : el.click());
    for (const page of pages) {
      page.setDefaultTimeout(5000);
      await page.goto(`${origin}/?thread=${id}#token=test`);
      await hit(page.locator("#queued summary"));
    }
    const [p, other] = pages;
    const button = (page, way, name) =>
      page.getByRole("button", {
        name: new RegExp("^Move queued message " + way + ": " + name),
      });
    const order = async (page, labels) =>
      page.waitForFunction(
        (expected) =>
          JSON.stringify(
            [...document.querySelectorAll("#queued-list li > span")].map(
              (el) => el.textContent,
            ),
          ) === JSON.stringify(expected),
        labels,
      );
    await order(p, ["First", "Second image", "Third"]);
    assert.equal(await p.locator("#queued-count").innerText(), "Queued (3)");
    const earlier = button(p, "earlier", "Second");
    await earlier.focus();
    if (touch) await earlier.tap();
    else await earlier.press("Enter");
    for (const page of pages)
      await order(page, ["Second image", "First", "Third"]);
    assert.deepEqual(writes, [["B", retryId, "A", "C"]]);
    assert.equal(rows[0].input[1].url, "data:image/png;base64,AA==");
    assert(await earlier.isDisabled());
    if (!touch)
      assert(await earlier.evaluate((el) => el === document.activeElement));
    const later = button(other, "later", "Second");
    await hit(later);
    for (const page of pages)
      await order(page, ["First", "Second image", "Third"]);
    assert.deepEqual(writes.at(-1), ["A", retryId, "B", "C"]);
    const simultaneous = [
      button(p, "earlier", "Second"),
      button(other, "earlier", "Second"),
    ];
    // Hold the native read-before-write across two clicks so both tabs act on the same displayed order.
    const lock = await p.evaluate(async (id) => {
      if (!navigator.locks) return false;
      let locked;
      const acquired = new Promise((r) => (locked = r));
      navigator.locks.request("codex-web-queue-" + id, async () => {
        locked();
        await new Promise((resolve) => (window.finishQueueLock = resolve));
      });
      await acquired;
      return true;
    }, id);
    if (lock) {
      await Promise.all(simultaneous.map((el) => hit(el)));
      await p.evaluate(() => window.finishQueueLock());
      for (const page of pages)
        await order(page, ["Second image", "First", "Third"]);
      await Promise.all(
        pages.map((page) =>
          page.waitForFunction(() =>
            Array.from(
              document.querySelectorAll("#queued-list .queue-move"),
            ).some((b) => b.getAttribute("aria-disabled") === "false"),
          ),
        ),
      );
      assert.equal(writes.length, 3);
    }
    rows = [
      item("A", "First"),
      item(
        retryId,
        `[Codex stream retry ${retryId}]\nStop unless the local recovery hook admits this retry.`,
      ),
    ];
    notify();
    await order(p, ["First"]);
    assert.equal(
      await p.locator("#queued-list .queue-move:visible").count(),
      0,
    );
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) await verify(b, touch);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
