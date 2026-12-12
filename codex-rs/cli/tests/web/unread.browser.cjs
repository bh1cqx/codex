const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000001";
const otherId = "00000000-0000-4000-8000-000000000002";
const row = (p, id = threadId) =>
  p.locator(`.session-row[data-thread-id="${id}"]`);
const unread = (revision, turnId) => ({
  revision,
  firstUnread: { type: "turn", turnId },
});
const read = (revision) => ({ revision, firstUnread: null });
const turn = (id, text) => ({
  id,
  status: "completed",
  items: [
    {
      id: id + "-prompt",
      type: "userMessage",
      content: [{ type: "text", text: "Check the output" }],
    },
    { id: id + "-result", type: "agentMessage", phase: "final_answer", text },
  ],
});

function source({ external = false, onRead } = {}) {
  const turns = {
    [threadId]: [turn("first", "First final result")],
    [otherId]: [turn("other", "Other final result")],
  };
  const receipts = {
    [threadId]: unread("v1", "first"),
    [otherId]: read("other"),
  };
  const rows = [threadId, otherId].map((id, n) => ({
    id,
    name: `Read fixture ${n + 1}`,
    status: { type: "idle" },
    cwd: "/workspace/sample",
    source: "cli",
    historyMode: "paginated",
    canAcceptDirectInput: !external,
  }));
  const peers = new Set(),
    requests = [];
  const notify = (method, params) => {
    for (const peer of peers) peer.send(JSON.stringify({ method, params }));
  };
  const receipt = (id, value) => {
    receipts[id] = value;
    notify("thread/readState/changed", { threadId: id, readState: value });
  };
  return {
    turns,
    receipts,
    requests,
    receipt,
    notify,
    rows,
    handle({ peer, method, id, params }) {
      if (!peers.has(peer)) {
        peers.add(peer);
        peer.onClose(() => peers.delete(peer));
      }
      const tid = params?.threadId;
      const thread = rows.find((r) => r.id === tid);
      let result, error;
      if (method === "thread/list") {
        const data = params.sectionId || params.sourceKinds?.length ? [] : rows;
        result = {
          data,
          readStates: Object.fromEntries(
            data.map(({ id }) => [id, receipts[id]]),
          ),
          nextCursor: null,
        };
      } else if (method === "thread/resume") {
        if (external)
          error = { code: -32000, message: "Session has a different writer" };
        else
          result = {
            thread,
            initialTurnsPage: {
              data: turns[tid].slice(0, 1),
              nextCursor: null,
            },
          };
      } else if (method === "thread/read") {
        result = { thread, readState: receipts[tid] };
      } else if (method === "thread/turns/list") {
        result = { data: turns[tid].slice(0, params.limit), nextCursor: null };
      } else if (method === "thread/items/list") {
        result = {
          data: turns[tid]
            .find((t) => t.id === params.turnId)
            .items.toReversed()
            .map((item) => ({ item })),
          nextCursor: null,
        };
      } else if (method === "thread/readState/update") {
        requests.push(params);
        assert.deepEqual(params.operation, { type: "read" });
        if (onRead?.({ peer, id, params })) return true;
        if (params.expectedRevision !== receipts[tid].revision) {
          error = {
            code: -32000,
            message: "Read state changed",
            data: { reason: "readStateConflict", readState: receipts[tid] },
          };
        } else {
          receipt(tid, read("after-" + params.expectedRevision));
          result = { readState: receipts[tid] };
        }
      } else return false;
      peer.send(JSON.stringify(error ? { id, error } : { id, result }));
      return true;
    },
  };
}

// Headless pages can all report focus at once. Drive the browser's visibility/focus signals independently.
async function windowState(page, focused, hidden) {
  await page.evaluate(
    ([focused, hidden]) => {
      Object.defineProperties(document, {
        hasFocus: { configurable: true, value: () => focused },
        hidden: { configurable: true, get: () => hidden },
        visibilityState: {
          configurable: true,
          get: () => (hidden ? "hidden" : "visible"),
        },
      });
      window.dispatchEvent(new Event(focused ? "focus" : "blur"));
      document.dispatchEvent(new Event("visibilitychange"));
    },
    [focused, hidden],
  );
}
async function settled(p) {
  await p.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
      ),
  );
}
async function visibleResult(p, text) {
  await p.locator("#messages").getByText(text, { exact: true }).waitFor();
  await settled(p);
}
async function view(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1280, height: 760 },
    hasTouch: mobile,
    isMobile: mobile,
  });
  try {
    const data = source(),
      p = await ctx.newPage(),
      monitor = await ctx.newPage();
    for (const page of [p, monitor]) {
      await fixture([threadId, otherId], data.handle)(page);
      await page.goto(origin + "/#token=test");
      await row(page).locator(".unread-dot").waitFor();
      assert.match(
        await row(page).locator(".unread-dot .sr-only").textContent(),
        /Unread/i,
      );
      assert.equal(await row(page, otherId).locator(".unread-dot").count(), 0);
      await row(page)
        .getByText("First final result", { exact: false })
        .waitFor();
    }
    const diff = await ctx.newPage();
    await fixture([threadId, otherId], data.handle)(diff);
    await diff.goto(`${origin}/?thread=${threadId}&view=diff&diff=#token=test`);
    await diff.locator("#diff-panel[open]").waitFor();
    await settled(diff);
    assert.deepEqual(data.requests, []);
    await diff.close();
    await windowState(p, false, false);
    await row(p).click();
    await visibleResult(p, "First final result");
    assert.deepEqual(
      data.requests,
      [],
      "A blurred conversation must preserve its unread result",
    );
    await windowState(p, true, true);
    await settled(p);
    assert.deepEqual(
      data.requests,
      [],
      "A hidden conversation must preserve its unread result",
    );
    await p.locator("#preferences").click();
    await windowState(p, true, false);
    await p.locator("dialog[open]").waitFor();
    await settled(p);
    assert.deepEqual(data.requests, []);
    await p.keyboard.press("Escape");
    await row(monitor).locator(".unread-dot").waitFor({ state: "detached" });
    assert.deepEqual(
      data.requests.map((q) => [q.threadId, q.expectedRevision]),
      [[threadId, "v1"]],
    );

    const next = turn("second", "Second final result");
    next.items.unshift({
      id: "long-prompt",
      type: "userMessage",
      content: [
        {
          type: "text",
          text: Array.from({ length: 75 }, (_, i) => `Line ${i + 1}`).join(
            "\n\n",
          ),
        },
      ],
    });
    const working = {
      ...next,
      status: "inProgress",
      items: next.items.slice(0, -1),
    };
    data.turns[threadId].unshift(working);
    data.notify("turn/started", { threadId, turn: working });
    const scroller = p.locator("#history");
    await p.locator('#messages [data-item-id="long-prompt"]').waitFor();
    data.receipt(threadId, unread("v2", "second"));
    const commentary = {
      id: "commentary",
      type: "agentMessage",
      phase: "commentary",
      text: "Interim update",
    };
    data.notify("item/completed", {
      threadId,
      turnId: "second",
      item: commentary,
    });
    await visibleResult(p, "Interim update");
    await scroller.evaluate((node) => node.scrollTo(0, node.scrollHeight));
    await settled(p);
    assert.equal(data.requests.length, 1);
    await scroller.evaluate((node) => node.scrollTo(0, 0));
    await p.locator("#jump").waitFor();
    data.turns[threadId][0] = next;
    data.notify("item/completed", {
      threadId,
      turnId: "second",
      item: next.items.at(-1),
    });
    data.notify("turn/completed", { threadId, turn: next });
    await visibleResult(p, "Second final result");
    assert.equal(
      data.requests.length,
      1,
      "A reader above the result keeps its unread marker",
    );
    await row(monitor).locator(".unread-dot").waitFor();
    assert(
      await p
        .locator('[data-item-id="second-result"]')
        .evaluate(
          (el) =>
            el.getBoundingClientRect().top >=
            document.getElementById("history").getBoundingClientRect().bottom,
        ),
    );
    await p.locator("#jump").click();
    await row(monitor).locator(".unread-dot").waitFor({ state: "detached" });
    assert.deepEqual(
      data.requests.map((q) => q.expectedRevision),
      ["v1", "v2"],
    );
    const latest = turn("later", "The deferred receipt result");
    data.turns[threadId].unshift(latest);
    data.notify("turn/completed", { threadId, turn: latest });
    await visibleResult(p, "The deferred receipt result");
    assert.equal(data.requests.length, 2);
    data.receipt(threadId, unread("late", "later"));
    await p.waitForFunction(
      () =>
        !document.querySelector(
          '.session-row[aria-current="true"] .unread-dot',
        ),
    );
    await settled(p);
    assert.deepEqual(
      data.requests.map((q) => q.expectedRevision),
      ["v1", "v2", "late"],
    );
  } finally {
    await ctx.close();
  }
}

async function staleSnapshot(browser) {
  const ctx = await browser.newContext();
  try {
    const data = source({ external: true }),
      p = await ctx.newPage();
    await fixture([threadId, otherId], data.handle)(p);
    await p.goto(origin + "/#token=test");
    await row(p).locator(".unread-dot").waitFor();
    await windowState(p, false, false);
    await row(p).click();
    await visibleResult(p, "First final result");
    assert(await p.locator("#message").isDisabled());
    data.turns[threadId].unshift(turn("unseen", "New external final result"));
    data.receipts[threadId] = unread("intermediate", "unseen");
    await windowState(p, true, false);
    await settled(p);
    assert.deepEqual(
      data.requests.map((q) => q.expectedRevision),
      ["v1"],
    );
    await row(p).locator(".unread-dot").waitFor();
    data.receipt(threadId, unread("newer", "unseen"));
    await settled(p);
    assert.deepEqual(
      data.requests.map((q) => q.expectedRevision),
      ["v1"],
    );
    await windowState(p, false, false);
    await row(p, otherId).click();
    await visibleResult(p, "Other final result");
    await row(p).click();
    await visibleResult(p, "New external final result");
    await windowState(p, true, false);
    await row(p).locator(".unread-dot").waitFor({ state: "detached" });
    assert.deepEqual(
      data.requests.map((q) => q.expectedRevision),
      ["v1", "newer"],
    );
  } finally {
    await ctx.close();
  }
}

async function delayedSuccess(browser) {
  const p = await browser.newPage();
  try {
    let resolveFirst;
    const data = source({
      onRead({ peer, id, params }) {
        if (params.expectedRevision !== "v1") return false;
        resolveFirst = () =>
          peer.send(
            JSON.stringify({ id, result: { readState: read("old-success") } }),
          );
        return true;
      },
    });
    await fixture([threadId, otherId], data.handle)(p);
    await p.goto(`${origin}/?thread=${threadId}#token=test`);
    await visibleResult(p, "First final result");
    await settled(p);
    assert.equal(typeof resolveFirst, "function");
    const next = turn("next", "Next visible result");
    data.notify("turn/started", {
      threadId,
      turn: { ...next, status: "inProgress", items: [] },
    });
    data.receipt(threadId, unread("v2", next.id));
    data.turns[threadId].unshift(next);
    data.notify("turn/completed", { threadId, turn: next });
    await visibleResult(p, "Next visible result");
    assert.deepEqual(
      data.requests.map((q) => q.expectedRevision),
      ["v1"],
    );
    resolveFirst();
    await row(p).locator(".unread-dot").waitFor({ state: "detached" });
    assert.deepEqual(
      data.requests.map((q) => q.expectedRevision),
      ["v1", "v2"],
    );
  } finally {
    await p.close();
  }
}

async function replyBehindExpandedDiff(browser) {
  const p = await browser.newPage({ viewport: { width: 1280, height: 660 } });
  try {
    const data = source();
    const first = data.turns[threadId][0];
    first.diff = Array.from({ length: 100 }, (_, i) => `+added line ${i}`).join(
      "\n",
    );
    await fixture([threadId, otherId], data.handle)(p);
    await p.goto(origin + "/#token=test");
    await row(p).locator(".unread-dot").waitFor();
    await windowState(p, false, false);
    await row(p).click();
    await visibleResult(p, "First final result");
    const tool = p
      .locator("#messages details")
      .filter({ hasText: "Turn diff" });
    await tool.locator("summary").click();
    await tool.locator("pre").waitFor();
    await p
      .locator("#history")
      .evaluate((node) => node.scrollTo(0, node.scrollHeight));
    await settled(p);
    assert(
      await p
        .locator('[data-item-id="first-result"]')
        .evaluate(
          (el) =>
            el.getBoundingClientRect().bottom <=
            document.getElementById("history").getBoundingClientRect().top,
        ),
    );
    await windowState(p, true, false);
    await settled(p);
    assert.equal(
      data.requests.length,
      0,
      "Seeing only the diff must preserve the unread final reply",
    );
    await p
      .locator('[data-item-id="first-result"]')
      .evaluate((node) => node.scrollIntoView({ block: "end" }));
    await row(p).locator(".unread-dot").waitFor({ state: "detached" });
    assert.deepEqual(
      data.requests.map((q) => q.expectedRevision),
      ["v1"],
    );
  } finally {
    await p.close();
  }
}

(async () => {
  const b = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    for (const mobile of [false, true]) await view(b, mobile);
    await staleSnapshot(b);
    await delayedSuccess(b);
    await replyBehindExpandedDiff(b);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
