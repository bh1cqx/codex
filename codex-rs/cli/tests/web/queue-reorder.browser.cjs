const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { expect } = require("playwright/test");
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
    let lists = 0;
    const peers = new Set(),
      writes = [], deletes = [];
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
      if (method === "initialize")
        result = { userAgent: "codex/0.174.0" };
      else if (method === "thread/resume")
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
      else if (method === "thread/queue/list") {
        lists++;
        result = { data: rows, nextCursor: null };
      } else if (method === "thread/queue/reorder") {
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
      } else if (method === "thread/queue/delete") {
        deletes.push(params.queuedSubmissionId);
        result = { deleted: true };
      } else if (
        [
          "thread/queue/add",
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
            [...document.querySelectorAll("#queued-list .queue-preview")].map(
              (el) => el.textContent,
            ),
          ) === JSON.stringify(expected),
        labels,
      );
    await order(p, ["First", "Second image", "Third"]);
    await p.evaluate(() => {
      window.queueChanges = 0;
      const observer = new MutationObserver(records => { window.queueChanges += records.length; });
      observer.observe(document.getElementById("queued-list"), {
        attributes: true, subtree: true, attributeFilter: ["aria-disabled"],
      });
    });
    for (const peer of peers)
      peer.send(JSON.stringify({ method: "item/agentMessage/delta",
        params: { threadId: id, turnId: "turn", itemId: "reply", delta: "Still working" } }));
    await p.locator('[data-item-id="reply"]').getByText("Still working", { exact: true }).waitFor();
    assert.equal(await p.evaluate(() => window.queueChanges), 0);
    const before = lists;
    notify();
    await expect.poll(() => lists).toBe(before + pages.length);
    await p.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await p.evaluate(() => window.queueChanges), 0);
    rows.push(item("D", "Fourth"));
    notify();
    await order(p, ["First", "Second image", "Third", "Fourth"]);
    assert.equal(await p.evaluate(() => window.queueChanges), 2);
    await hit(button(p, "later", "First"));
    await order(p, ["Second image", "First", "Third", "Fourth"]);
    assert.deepEqual(writes.splice(0), [["B", retryId, "A", "C", "D"]]);
    [rows[0], rows[2]] = [rows[2], rows[0]];
    rows.pop();
    notify();
    await order(p, ["First", "Second image", "Third"]);
    const longPrompts = ["Alder", "Birch", "Cedar"].map(
      (word) => `Check ${word} cabinet labels against the inventory before the next count.`,
    );
    if (touch) await p.addStyleTag({ content: "#queued { --prompt-font-size: 24px; --other-font-size: 24px; }" });
    for (const [index, record] of [rows[0], rows[2], rows[3]].entries()) record.input[0].text = longPrompts[index];
    notify();
    await order(p, [longPrompts[0], longPrompts[1] + " image", longPrompts[2]]);
    const remembered = await p.locator("#queued-list li").first().elementHandle();
    await hit(p.locator("#queued summary"));
    await hit(p.locator("#queued summary"));
    assert(await p.locator("#queued-list li").first().evaluate((row, original) => row === original, remembered));
    await remembered.dispose();
    const entries = p.locator("#queued-list li");
    for (const row of await entries.all()) {
      const prompt = row.locator(".queue-preview");
      assert(await prompt.evaluate((label) => {
        const range = new Range();
        range.setStart(label.firstChild, 0);
        range.setEnd(label.firstChild, label.textContent.indexOf(" cabinet"));
        const style = getComputedStyle(label);
        const canvas = document.createElement("canvas").getContext("2d");
        canvas.font = style.font;
        const ellipsis = label.scrollWidth > label.clientWidth ? canvas.measureText("…").width : 0;
        return range.getBoundingClientRect().width + ellipsis <= label.clientWidth;
      }), "the word distinguishing the queued prompt fits before the ellipsis");
      for (const name of ["edit", "remove"]) {
        const action = row.locator(`.queue-${name}`);
        assert.equal(await action.locator(".icon").isVisible(), touch);
        assert.equal(await action.locator("span").isVisible(), !touch);
      }
    }
    for (const [index, record] of [rows[0], rows[2], rows[3]].entries()) record.input[0].text = ["First", "Second", "Third"][index];
    notify();
    await order(p, ["First", "Second image", "Third"]);
    assert.equal(await p.locator("#queued-count").innerText(), "Queued (3)");
    const edit = p.getByRole("button", { name: /^Edit queued message Second/ });
    const remove = p.getByRole("button", { name: /^Remove queued message Second/ });
    const prefix = "Second " + "r".repeat(290);
    rows[2].input[0].text = prefix + " old";
    notify();
    const excerpt = prefix.slice(0, 239) + "…";
    await order(p, ["First", excerpt, "Third"]);
    const original = await remove.elementHandle();
    await remove.focus();
    await p.keyboard.down("Space");
    rows[2].input[0].text = prefix + " updated";
    notify();
    await p.waitForFunction(node => !node.isConnected, original);
    await original.dispose();
    await p.keyboard.up("Space");
    await order(p, ["First", excerpt, "Third"]);
    assert.deepEqual(writes, []);

    const savedImage = rows[2].input[1];
    const priorImage = await remove.elementHandle();
    await remove.focus();
    await p.keyboard.down("Space");
    // Deliver the replacement on the socket before the next painted frame.
    await p.evaluate(() => {
      const raf = window.requestAnimationFrame.bind(window), frames = [];
      window.requestAnimationFrame = callback => {
        frames.push(callback);
        if (callback.name === "render") window.queueRenderPending = true;
        return 1;
      };
      window.releaseQueueRender = () => {
        window.requestAnimationFrame = raf;
        for (const callback of frames) raf(callback);
      };
    });
    const changedImage = "data:image/png;base64,AQ==";
    rows[2].input[1] = { type: "image", url: changedImage };
    notify();
    await p.waitForFunction(() => window.queueRenderPending, null, {polling: 10});
    assert(await priorImage.evaluate(node => node.isConnected));
    await p.keyboard.up("Space");
    await p.evaluate(() => window.releaseQueueRender());
    await p.waitForFunction(node => !node.isConnected, priorImage);
    await priorImage.dispose();
    assert.deepEqual(deletes, []);
    await order(p, ["First", excerpt, "Third"]);
    assert.deepEqual(writes, []);
    rows[2].input[1] = savedImage;
    rows[2].input[0].text = "Second";
    notify();
    await order(p, ["First", "Second image", "Third"]);
    await remove.focus();
    await p.keyboard.down("Space");
    rows[2].input[0].text = "Second changed";
    notify();
    await order(p, ["First", "Second changed image", "Third"]);
    await p.keyboard.up("Space");
    assert(await remove.evaluate((el) => el === document.activeElement));
    assert.deepEqual(writes, []);
    await edit.focus();
    await hit(button(other, "earlier", "Second"));
    await order(p, ["Second changed image", "First", "Third"]);
    assert(await edit.evaluate((el) => el === document.activeElement));
    await button(p, "later", "Second").focus();
    await p.keyboard.down("Enter");
    await order(p, ["First", "Second changed image", "Third"]);
    rows[2].input[0].text = "Second remote edit";
    notify();
    await order(p, ["First", "Second remote edit image", "Third"]);
    await p.keyboard.down("Enter");
    await p.keyboard.up("Enter");
    await p.evaluate(() => new Promise((done) =>
      requestAnimationFrame(() => requestAnimationFrame(done)),
    ));
    assert.equal(writes.length, 2);
    assert(await button(p, "later", "Second").evaluate((el) => el === document.activeElement));
    assert.deepEqual(writes.splice(0), [
      ["B", retryId, "A", "C"], ["A", retryId, "B", "C"],
    ]);
    rows[2].input[0].text = "Second";
    notify();
    await order(p, ["First", "Second image", "Third"]);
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
    await edit.focus();
    await p.keyboard.down("Space");
    rows = [
      item("A", "First"),
      item(
        retryId,
        `[Codex stream retry ${retryId}]\nStop unless the local recovery hook admits this retry.`,
      ),
    ];
    notify();
    await order(p, ["First"]);
    await p.keyboard.up("Space");
    assert(await p.locator("#queued-count").evaluate((el) => el === document.activeElement));
    assert(await p.locator("#dialog").isHidden());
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
