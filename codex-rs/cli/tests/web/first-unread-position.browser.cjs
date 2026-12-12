const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000001";
const turns = Array.from({ length: 12 }, (_, index) => {
  const id = `turn-${12 - index}`;
  return {
    id,
    status: "completed",
    items: [
      {
        id: `result-${id}`,
        type: "agentMessage",
        phase: "final_answer",
        text: `Result for ${id}. `.repeat(90),
      },
    ],
  };
});

async function verify(browser, mobile, action) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 390 : 1280, height: 800 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(5000);
  const headers = Promise.withResolvers(),
    recent = Promise.withResolvers(),
    resumed = Promise.withResolvers(),
    pendingResume = Promise.withResolvers();
  const thread = {
    id: threadId,
    name: "Saved transcript",
    cwd: "/fixture",
    source: "cli",
    status: { type: "idle" },
    historyMode: "paginated",
    canAcceptDirectInput: true,
  };
  const receipt = {
    revision: "r1",
    firstUnread: { type: "turn", turnId: "turn-4" },
  };
  const writes = [];
  let attached = false;
  const marked = page.locator(
    '[data-turn-start="turn-4"][data-catchup-target]',
  );
  const history = page.locator("#history");
  const settle = () =>
    page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
    );
  const gap = () =>
    history.evaluate((h) => h.scrollHeight - h.clientHeight - h.scrollTop);
  try {
    // Keep the selected conversation's first paint behind the native resume response.
    await page.addInitScript(() => {
      const schedule = requestAnimationFrame.bind(window),
        cancel = cancelAnimationFrame.bind(window),
        held = new Map();
      let id = 0;
      let paused = false;
      window.requestAnimationFrame = (cb) => {
        if (!paused) return schedule(cb);
        held.set(--id, cb);
        return id;
      };
      window.cancelAnimationFrame = (id) => {
        if (!held.delete(id)) cancel(id);
      };
      window.holdFrames = (hold) => {
        paused = hold;
        if (!hold) {
          for (const cb of held.values()) schedule(cb);
          held.clear();
        }
      };
    });
    await fixture([threadId], ({ peer, id, method, params }) => {
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "codex/0.174.0" });
      else if (method === "thread/list")
        send({
          data:
            params.archived || params.sectionId || params.sourceKinds?.length
              ? []
              : [thread],
          readStates: { [threadId]: receipt },
          nextCursor: null,
        });
      else if (method === "thread/resume") {
        attached = true;
        const reply = () => send({
          thread,
          initialTurnsPage: { data: [turns[0]], nextCursor: "1" },
        });
        if (action === "loading-painted") pendingResume.resolve(reply);
        else reply();
      } else if (method === "thread/read") {
        send({ thread, readState: receipt });
        if (attached) resumed.resolve();
      } else if (method === "thread/turns/list") {
        const start = Number(params.cursor || "0"),
          rows = turns.slice(start, start + params.limit);
        const reply = () =>
          send({
            data: rows.map((turn) =>
              params.itemsView === "notLoaded"
                ? { ...turn, items: [], itemsView: "notLoaded" }
                : turn,
            ),
            nextCursor:
              start + rows.length < turns.length
                ? String(start + rows.length)
                : null,
          });
        if (
          attached &&
          params.cursor === "1" &&
          params.limit === 7 &&
          params.itemsView === "full"
        )
          recent.resolve(reply);
        else if (
          attached &&
          action !== "target-first" && action !== "loading-painted" &&
          params.itemsView === "notLoaded" &&
          params.limit === 32
        )
          headers.resolve(reply);
        else reply();
      } else if (method === "thread/readState/update") {
        writes.push(params);
        send({ readState: { revision: "r2", firstUnread: null } });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=fixture");
    const row = page.locator(`#session-entry-${threadId}`);
    await row.locator(".unread-dot").waitFor();
    await row.locator(".row-more").click();
    let open;
    if (action === "preview") {
      await page.getByRole("menuitem", { name: "Preview session" }).click();
      const preview = page.getByRole("dialog", { name: "Session preview" });
      open = preview.getByRole("button", { name: "Open at first unread", exact: true });
      await open.waitFor();
      assert.deepEqual(writes, []);
      assert.equal(attached, false);
    } else open = page.getByRole("menuitem", { name: "Open at first unread" });
    if (action === "loading-painted") {
      await open.click();
      const reply = await pendingResume.promise;
      await page.locator("#messages[inert]").waitFor({ state: "attached" });
      await page.evaluate(() => window.holdFrames(true));
      reply();
      await marked.waitFor({ state: "attached" });
      const focused = await marked.evaluate((node) => node === document.activeElement && !node.closest("[inert]"));
      await page.evaluate(() => window.holdFrames(false));
      (await recent.promise)();
      assert(focused, "A completed resume must make the visible unread marker interactive before focusing it");
    } else if (action === "target-first") {
      await open.evaluate((item) => {
        window.holdFrames(true);
        item.click();
      });
      await resumed.promise;
      await page.evaluate(() => window.holdFrames(false));
      await marked.waitFor();
      (await recent.promise)();
    } else {
      if (mobile) await open.tap();
      else await open.click();
      (await recent.promise)();
      await page
        .locator('[data-item-id="result-turn-5"]')
        .waitFor({ state: "attached" });
      const release = await headers.promise;
      if (action === "scroll") {
        await history.evaluate((h) => {
          h.dispatchEvent(
            new WheelEvent("wheel", { deltaY: -200, bubbles: true }),
          );
          h.scrollTop = (h.scrollHeight - h.clientHeight) / 2;
        });
      } else if (action === "latest") {
        await history.evaluate((h) => {
          h.scrollTop = (h.scrollHeight - h.clientHeight) / 2;
        });
        await page.locator("#jump").click();
      } else if (action === "leave") await page.locator("#back").click();
      await settle();
      const position = await history.evaluate((h) => h.scrollTop);
      release();
      if (action !== "recent-first" && action !== "preview") {
        await settle();
        assert.equal(await marked.count(), 0);
        if (action === "scroll")
          assert.equal(await history.evaluate((h) => h.scrollTop), position);
        if (action === "latest") assert(Math.abs(await gap()) <= 1);
        if (action === "leave")
          assert(!new URL(page.url()).searchParams.has("thread"));
        assert(await page.locator("#notice").isHidden());
        return;
      }
    }
    await page
      .locator('[data-item-id="result-turn-5"]')
      .waitFor({ state: "attached" });
    await marked.waitFor();
    await settle();
    assert(
      await marked.evaluate((node) => {
        const h = document.getElementById("history").getBoundingClientRect(),
          r = node.getBoundingClientRect();
        return (
          document.activeElement === node &&
          r.top >= h.top - 1 &&
          r.bottom <= h.bottom + 1
        );
      }),
      "The focused first unread turn must stay visible after recent history arrives",
    );
    assert((await gap()) > 100);
    assert.deepEqual(writes, []);
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const mobile of [false, true])
      for (const action of [
        "loading-painted",
        "target-first",
        "recent-first",
        "preview",
        "scroll",
        "latest",
        "leave",
      ])
        await verify(browser, mobile, action);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
