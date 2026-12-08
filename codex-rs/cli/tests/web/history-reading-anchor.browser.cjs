const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { mockPreferences } = require("./preferences.browser.cjs");

const id = "00000000-0000-4000-8000-000000000019";
const note = (n) => ({
  id: `note-${n}`,
  type: "agentMessage",
  phase: "commentary",
  text: `Review section ${n + 1}. Annotate the fixture before opening the next section.`,
});
const command = (id, status, output) => ({
  id,
  type: "commandExecution",
  command: "verify sample entries",
  status,
  startedAtMs: 30,
  aggregatedOutput: output,
});
const lines = Array.from(
  { length: 22 },
  (_, i) => `Checking sample field ${i}: passed`,
).join("\n");
const settle = (page) =>
  page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
      ),
  );
async function verify(browser, width, readingTool) {
  const phone = width === 390;
  const ctx = await browser.newContext({
    viewport: { width, height: 844 },
    hasTouch: phone,
    isMobile: phone,
    reducedMotion: "reduce",
  });
  try {
    const p = await ctx.newPage(),
      first = command("active", "inProgress", lines),
      waiting = {
        ...command("parallel", "inProgress", lines),
        startedAtMs: 10,
      };
    const items = Array.from({ length: 35 }, (_, i) =>
      readingTool
        ? note(i)
        : {
            id: `note-${i}`,
            type: "userMessage",
            content: [{ type: "text", text: "Check this." }],
          },
    );
    const inspect = command("inspection", "completed", lines);
    if (readingTool) items.splice(23, 0, inspect);
    items.splice(18, 0, waiting, first);
    let socket;
    await fixture([id], ({ id: n, method, peer }) => {
      if (method !== "thread/resume") return false;
      socket = peer;
      peer.send(
        JSON.stringify({
          id: n,
          result: {
            thread: {
              id,
              name: "Review sample results",
              status: { type: "active" },
              canAcceptDirectInput: true,
            },
            initialTurnsPage: {
              data: [{ id: "current", status: "inProgress", items }],
              nextCursor: null,
            },
          },
        }),
      );
      return true;
    })(p);
    const notify = (method, params) =>
      socket.send(
        JSON.stringify({
          method,
          params: { threadId: id, turnId: "current", ...params },
        }),
      );
    const history = p.locator("#history"),
      reading = p.locator(
        `[data-item-id="${readingTool ? "inspection" : "note-22"}"]`,
      );
    const inset = () =>
      reading.evaluate(
        (n) =>
          n.getBoundingClientRect().top -
          document.getElementById("history").getBoundingClientRect().top,
      );
    await p.goto(`${origin}/?thread=${id}#token=test`);
    await p.locator('[data-item-id="active"] .command-output').waitFor();
    if (readingTool) {
      await reading.locator("summary").click();
      await reading.locator(".command-output").waitFor();
    }
    await reading.evaluate((node) => {
      const el = document.getElementById("history");
      el.scrollTop +=
        node.getBoundingClientRect().top - el.getBoundingClientRect().top - 70;
    });
    const latest = p.getByRole("button", { name: "Latest", exact: true });
    await latest.waitFor();
    await settle(p);
    const before = await inset();
    assert(Math.abs(before - 70) < 1);
    const afterEach = async (label) => {
      await settle(p);
      const after = await inset();
      assert(
        Math.abs(after - before) <= 1,
        `${label} moved the reading line from ${before}px to ${after}px`,
      );
      assert(await latest.isVisible());
    };
    notify("item/commandExecution/outputDelta", {
      itemId: "active",
      delta: "\nSample output changed.",
    });
    await p
      .locator('[data-item-id="active"] .command-output')
      .getByText(/Sample output changed/)
      .waitFor({ state: "attached" });
    await afterEach("Streaming output above the viewport");
    if (readingTool) {
      await reading.evaluate((n) => (window.oldReadingTool = n));
      notify("item/completed", {
        item: { ...inspect, durationMs: 5000, exitCode: 0 },
      });
    }
    notify("item/completed", {
      item: { ...first, status: "completed", exitCode: 0 },
    });
    await p.waitForFunction(
      () => !document.querySelector('[data-item-id="active"]').open,
    );
    await afterEach("Completing a tool above the viewport");
    if (readingTool)
      assert(
        await reading.evaluate((n) => n.open && n !== window.oldReadingTool),
      );
    await p
      .locator('[data-item-id="parallel"] .command-output')
      .waitFor({ state: "attached" });
    await afterEach("Reopening the parallel tool output above the viewport");
    notify("item/started", { item: command("later", "inProgress", lines) });
    await p
      .locator('[data-item-id="later"] .command-output')
      .waitFor({ state: "attached" });
    await afterEach("Opening a different live tool below the viewport");
    await latest.click();
    await settle(p);
    assert(!(await latest.isVisible()));
    assert(
      await history.evaluate(
        (n) => n.scrollHeight - n.scrollTop - n.clientHeight <= 1,
      ),
    );
  } finally {
    await ctx.close();
  }
}
async function verifyIncomingTurn(browser, width, selectionMode) {
  const selected = selectionMode !== "none";
  const phone = width < 600;
  const page = await browser.newPage({
    viewport: { width, height: phone ? 780 : 840 },
    hasTouch: phone,
    isMobile: phone,
    reducedMotion: "reduce",
  });
  try {
    const turnId = (i) =>
      `00000000-0000-4000-8001-${String(i).padStart(12, "0")}`;
    const firstAnswer = (i) =>
      `Synthetic turn ${i}. ` + "Review the local fixture. ".repeat(32);
    const lastPrompt = "Count the final entries in this group.";
    const turns = Array.from({ length: 6 }, (_, i) => ({
      id: turnId(i),
      status: "completed",
      itemsView: "full",
      startedAt: 1764302400 + i * 600,
      durationMs: 850,
      items: [
        {
          id: `q-${i}`,
          type: "userMessage",
          content: [
            { type: "text", text: i === 5 ? lastPrompt : `Group ${i}.` },
          ],
        },
        {
          id: `a-${i}`,
          type: "agentMessage",
          phase: "final_answer",
          text: firstAnswer(i),
        },
      ],
    }));
    const thread = {
      id,
      name: "Local review",
      cwd: "/fixture",
      historyMode: "paginated",
      canAcceptDirectInput: true,
      status: { type: "idle" },
    };
    const preferences = mockPreferences();
    preferences.replaceOnDisk({
      ...preferences.current,
      desktopFontSizes: { prompt: 16, reply: 20, other: 16 },
    });
    let socket;
    await fixture([id], (request) => {
      if (preferences.handle(request)) return true;
      const { peer, method, id: req } = request;
      socket = peer;
      let result;
      if (method === "initialize") result = { userAgent: "codex/0.174.0" };
      else if (method === "thread/resume" || method === "thread/read")
        result = {
          thread,
          initialTurnsPage: { data: turns.toReversed(), nextCursor: null },
        };
      else return false;
      peer.send(JSON.stringify({ id: req, result }));
      return true;
    })(page);
    const emit = (method, params) =>
      socket.send(
        JSON.stringify({ method, params: { threadId: id, ...params } }),
      );
    const marker = (i) =>
      page.locator(`.history-first-unread[data-turn-start="${turnId(i)}"]`);
    const unread = (i) =>
      emit("thread/readState/changed", {
        readState: {
          revision: `v${i}`,
          firstUnread: { type: "turn", turnId: turnId(i) },
        },
      });
    const history = page.locator("#history"),
      prompt = page.locator('[data-item-id="q-5"] .rich p');
    await page.goto(`${origin}/?thread=${id}#token=test`);
    await prompt.waitFor();
    // PageUp can keep scrolling after Latest appears, including past the next three paints.
    await history.evaluate((h) => {
      h.addEventListener("keydown", () => {
        const initialTop = h.scrollTop;
        h.addEventListener("scrollend", function pageUpEnded() {
          if (h.scrollTop >= initialTop) return;
          h.removeEventListener("scrollend", pageUpEnded);
          h.dataset.pageUpComplete = "true";
        });
      }, { once: true });
    });
    await history.press("PageUp");
    await page.locator('#history[data-page-up-complete="true"]').waitFor();
    await page.locator("#jump").waitFor();
    // The first-unread boundary starts just above the prompt the operator is reading.
    unread(5);
    await marker(5).waitFor();
    const field = page.locator("#message");
    await field.fill("Keep the existing draft.\nSecond line.");
    await settle(page);
    const glyph = () =>
      page.evaluate(() => {
        const el = document.querySelector(
          `[data-item-id="${window.readGlyphId ?? "q-5"}"] .rich p`,
        );
        const range = new Range();
        range.setStart(el.firstChild, 0);
        range.setEnd(el.firstChild, 5);
        const { x, y } = range.getBoundingClientRect();
        return { x, y };
      });
    if (selected)
      await prompt.evaluate((p, backwards) => {
        let first = p.firstChild,
          last = first,
          start = 0,
          end = 5;
        if (backwards) {
          first = document.querySelector(
            '[data-item-id="a-4"] .rich p',
          ).firstChild;
          last = document.querySelector(
            '[data-item-id="a-5"] .rich p',
          ).firstChild;
          start = first.length - 20;
          end = 20;
        }
        const selection = getSelection();
        if (backwards) selection.setBaseAndExtent(last, end, first, start);
        else selection.setBaseAndExtent(first, start, last, end);
        window.readSelection = {
          anchor: selection.anchorNode,
          focus: selection.focusNode,
          anchorOffset: selection.anchorOffset,
          focusOffset: selection.focusOffset,
        };
      }, selectionMode === "across");
    await history.evaluate((h, offset) => {
      const prompt = h.querySelector('[data-item-id="q-5"]');
      const midpoint = h.getBoundingClientRect().top + h.clientHeight / 2;
      const box = prompt.getBoundingClientRect();
      h.scrollTop += box.top + box.height / 2 - midpoint - offset;
    }, selected && phone ? 75 : 0);
    await settle(page);
    let start = await glyph();
    const check = async (label) => {
      await settle(page);
      const position = await glyph();
      for (const axis of ["x", "y"])
        assert(
          Math.abs(position[axis] - start[axis]) <= 1,
          `${width}px ${selectionMode} ${label} moved ${axis} from ${start[axis]} to ${position[axis]}`,
        );
      if (selected) {
        assert(
          await page.evaluate(() => {
            const selection = getSelection(),
              saved = window.readSelection;
            return (
              selection.anchorNode === saved.anchor &&
              selection.anchorOffset === saved.anchorOffset &&
              selection.focusNode === saved.focus &&
              selection.focusOffset === saved.focusOffset
            );
          }),
        );
        if (selectionMode !== "across")
          assert.equal(
            await page.evaluate(() => getSelection().toString()),
            "Count",
          );
      }
      assert(await page.locator("#jump").isVisible());
    };
    const fresh = { id: turnId(6), status: "inProgress", items: [] };
    emit("turn/started", { turn: fresh });
    emit("thread/status/changed", {
      status: { type: "active", activeFlags: [] },
    });
    await page.locator("#turn-status").waitFor();
    await check("start");
    const beforeWheel = await history.evaluate((h) => h.scrollTop);
    if (!selected && browser.browserType().name() === "chromium") {
      const box = await history.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, -96);
      await page.waitForFunction(
        (top) => document.getElementById("history").scrollTop < top - 80,
        beforeWheel,
      );
      await settle(page);
      await history.evaluate((h) => {
        const box = h.getBoundingClientRect();
        const row = document
          .elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
          .closest("[data-item-id]");
        window.readGlyphId = row.dataset.itemId;
      });
      start = await glyph();
    }
    emit("item/completed", {
      turnId: fresh.id,
      item: {
        id: "fresh-reply",
        type: "agentMessage",
        text: "Another reported result.",
      },
    });
    await page.locator('[data-item-id="fresh-reply"]').waitFor();
    if (selectionMode !== "word") {
      unread(6);
      await marker(6).waitFor();
      await check("unread");
    }
    emit("turn/completed", { turn: { ...fresh, status: "completed" } });
    emit("thread/status/changed", { status: { type: "idle" } });
    await page.locator("#turn-status").waitFor({ state: "hidden" });
    if (selectionMode === "word") {
      await check("completion");
      unread(6);
      await marker(6).waitFor();
    }
    await check("completion");
  } finally {
    await page.close();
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
      await verifyIncomingTurn(b, 320, "none");
      await verifyIncomingTurn(b, 320, "word");
      await verifyIncomingTurn(b, 320, "across");
      await verifyIncomingTurn(b, 1360, "across");
      for (const width of [390, 1280]) {
        await verify(b, width, false);
        await verify(b, width, true);
      }
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
