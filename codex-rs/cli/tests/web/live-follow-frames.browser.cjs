// Settled geometry misses a lazy tool body opening a frame after the transcript follows it.
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { mockPreferences } = require("./preferences.browser.cjs");
const id = "00000000-0000-4000-8000-000000000081";
const turnId = "current";
const tool = (id, status) => ({
  id,
  type: "commandExecution",
  command: `inspect ${id}`,
  status,
  aggregatedOutput: Array.from(
    { length: 120 },
    (_, i) => `${id} line ${i}`,
  ).join("\n"),
  ...(status === "completed" && { exitCode: 0 }),
});
function earlierAnswers(phase) {
  return Array.from({ length: 32 }, (_, i) => ({
    id: `m${i}`, type: "agentMessage", phase, text: `Previous answer ${i}. ` + "Recorded text. ".repeat(16),
  }));
}
async function openSession(page, items, prefs) {
  let socket;
  await fixture([id], frame => {
    if (prefs?.handle(frame)) return true;
    if (frame.method !== "thread/resume") return false;
    socket = frame.peer;
    socket.send(JSON.stringify({ id: frame.id, result: {
      thread: { id, name: "Follow fixture", cwd: "/fixture", canAcceptDirectInput: true, status: { type: "active" } },
      initialTurnsPage: { data: [{ id: turnId, status: "inProgress", items }], nextCursor: null },
    } }));
    return true;
  })(page);
  await page.goto(`${origin}/?thread=${id}#token=test`);
  return (method, params) => socket.send(JSON.stringify({ method, params: { threadId: id, turnId, ...params } }));
}

async function run(browser) {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const p = await ctx.newPage();
    const send = await openSession(p, earlierAnswers());
    const message = p.locator('[data-item-id="m31"]');
    await message.waitFor();
    await p.waitForFunction(() => {
      const h = document.getElementById("history");
      return (
        h.scrollTop > 0 &&
        Math.abs(h.scrollHeight - h.scrollTop - h.clientHeight) <= 1
      );
    });
    await p.evaluate(() => {
      const history = document.getElementById("history");
      const bottom = () => document.getElementById("jump").hidden
        ? history.scrollHeight - history.clientHeight - history.scrollTop : null;
      window.followSamples = [];
      window.transition = "";
      window.frameBarrier = () =>
        new Promise((r) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          ),
        );
      const channel = new MessageChannel();
      channel.port1.onmessage = ({ data }) => {
        window.followSamples[data].after = bottom();
      };
      function sample() {
        const i =
          window.followSamples.push({
            at: bottom(),
            phase: window.transition,
          }) - 1;
        channel.port2.postMessage(i);
        requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    });
    for (const [name, method, item] of [
      [
        "reasoning",
        "item/started",
        { id: "r", type: "reasoning", summary: ["Checking"], content: [] },
      ],
      ["live tool", "item/started", tool("a", "inProgress")],
      ["second tool", "item/started", tool("b", "inProgress")],
      ["return to first", "item/completed", tool("b", "completed")],
      ["finish first", "item/completed", tool("a", "completed")],
      ["streamed reply", "item/agentMessage/delta", null],
      ["continued reply on new lines", "item/agentMessage/delta", null],
    ]) {
      await p.evaluate((phase) => (window.transition = phase), name);
      send(
        method,
        item
          ? { item }
          : { itemId: "reply", delta: "\n\nLine one\n\nLine two\n\nLine three" },
      );
      await p.evaluate(() => frameBarrier());
    }
    const data = await p.evaluate(() =>
      window.followSamples.filter((v) => v.phase),
    );
    assert(data.some(v => v.phase === "second tool" && v.at !== null),
      "a newer running tool must keep following until an activity finishes");
    for (const { at, after, phase } of data) {
      assert(
        at === null || Math.abs(at) <= 1,
        `rAF during ${phase} left ${at}px below the viewport`,
      );
      if (after != null)
        assert(
          Math.abs(after) <= 1,
          `The following task during ${phase} left ${after}px below the viewport`,
        );
    }
  } finally {
    await ctx.close();
  }
}
async function checkCollapse(browser, width, mode) {
  const page = await browser.newPage({
    viewport: { width, height: 800 }, isMobile: width < 600, hasTouch: width < 600,
    reducedMotion: "reduce",
  });
  try {
    const prefs = mockPreferences();
    const formatted = mode === "formatted" || mode === "scrollable-code";
    const recap = mode === "recap";
    const shortHistory = mode === "short-history";
    const pin = formatted || recap || mode === "following";
    prefs.replaceOnDisk({
      ...prefs.current, desktopActivityGroups: "collapsed", mobileActivityGroups: "collapsed",
      desktopPinTurnPrompt: pin, mobilePinTurnPrompt: pin,
    });
    const oversized = formatted || recap || mode === "oversized" || mode === "resize";
    const count = oversized ? 44 : 2;
    const currentOutput = mode === "following" ? "Current output" : "Current output 0\nCurrent output 1\nCurrent output 2";
    const commands = Array.from({ length: count }, (_, i) => ({
      ...tool("step-" + i, i === count - 1 ? "inProgress" : "completed"),
      aggregatedOutput: i === count - 1 ? currentOutput : "",
    }));
    const prompt = { id: "question", type: "userMessage", content: [{ type: "text", text: "Check the output." }] };
    if (recap) Object.assign(commands[0], { status: "failed", exitCode: 1 });
    const previous = shortHistory ? [] : earlierAnswers(recap ? "commentary" : undefined);
    const items = [prompt, ...previous, ...commands];
    if (formatted) {
      const code = mode === "scrollable-code" ? "output\n".repeat(80) : "ready\n";
      items.push({ id: "formatted", type: "agentMessage", text: "```\n" + code + "```\n\n---" });
    }
    const send = await openSession(page, items, prefs);
    const live = commands.at(-1);
    await page.locator('#messages .activity-group[open] [data-item-id="' + live.id + '"] .command-output').waitFor();
    await page.waitForFunction(shortHistory => {
      const h = document.getElementById("history");
      return (shortHistory ? h.scrollTop === 0 : h.scrollTop > 0) &&
        Math.abs(h.scrollHeight - h.scrollTop - h.clientHeight) <= 1;
    }, shortHistory);
    const measure = () => page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const history = document.getElementById("history"), messages = document.getElementById("messages");
      const view = history.getBoundingClientRect(), group = messages.querySelector(".activity-group");
      const line = new Range();
      line.selectNodeContents(group.querySelector(".activity-count"));
      const summary = line.getBoundingClientRect();
      const previous = messages.querySelector('[data-item-id="m18"]');
      const reply = messages.querySelector('[data-item-id="reply"] .rich p:last-child');
      return {
        top: history.scrollTop, gap: history.scrollHeight - history.clientHeight - history.scrollTop,
        height: history.clientHeight, groupHeight: group.offsetHeight,
        previous: previous && previous.getBoundingClientRect().top - view.top,
        summaryTop: summary.top - view.top, summaryBottom: summary.bottom - view.top,
        replyBottom: reply && reply.getBoundingClientRect().bottom - view.top,
      };
    });
    if (mode === "older") {
      await page.locator('[data-item-id="m18"]').evaluate(el => {
        const h = document.getElementById("history");
        h.dispatchEvent(new WheelEvent("wheel", { deltaY: -300, bubbles: true }));
        h.scrollTop += el.getBoundingClientRect().top - h.getBoundingClientRect().top - 58;
      });
      await page.locator("#jump").waitFor();
    }
    if (mode === "manual") {
      const summary = page.locator("#messages .activity-group > summary");
      await summary.click();
      await page.waitForFunction(() => !document.querySelector("#messages .activity-group").open);
      const manual = await measure();
      const group = page.locator("#messages .activity-group");
      assert(manual.summaryTop >= -1 && manual.summaryBottom <= manual.height + 1);
      await summary.click();
      await page.waitForFunction(() => document.querySelector("#messages .activity-group").open);
      send("item/completed", { item: { ...live, status: "completed", exitCode: 0 } });
      await page.waitForFunction(() => !document.querySelector("#messages .tool[data-live]"));
      assert(await group.evaluate(node => node.open), "an explicit open survives completion");
      return;
    }
    if (mode === "scrollable-code")
      await page.locator('[data-item-id="formatted"] pre').evaluate(pre => { pre.scrollTop = 83; });
    if (shortHistory) {
      const [column, question] = await Promise.all([
        page.locator("#messages").boundingBox(),
        page.locator('[data-item-id="question"]').boundingBox(),
      ]);
      assert(Math.abs(column.x + column.width - question.x - question.width) <= 1,
        "a short prompt must stay aligned to the end of the transcript");
    }
    const before = await measure();
    await page.evaluate(() => {
      const history = document.getElementById("history");
      window.collapseTops = [];
      const sample = () => {
        if (!window.collapseTops) return;
        window.collapseTops.push(history.scrollTop);
        requestAnimationFrame(sample);
      };
      sample();
    });
    const completed = { ...live, status: "completed", exitCode: 0 };
    if (recap) {
      send("turn/completed", { turn: {
        id: turnId, status: "completed", durationMs: 1_691_000, items: [...items.slice(0, -1), completed],
      } });
    } else send("item/completed", { item: completed });
    await page.waitForFunction(() => !document.querySelector("#messages .activity-group").open);
    const after = await measure();
    const tops = await page.evaluate(() => {
      const result = window.collapseTops;
      delete window.collapseTops;
      return result;
    });
    if (recap) {
      const geometry = await page.locator(".turn-recap").evaluate(row => {
        const range = new Range();
        range.selectNodeContents(row.querySelector(".recap-outcome"));
        const outcome = range.getBoundingClientRect();
        range.selectNodeContents(row.querySelector("button[data-session-tool]"));
        return {
          top: outcome.top, bottom: outcome.bottom, actionTop: range.getBoundingClientRect().top,
          dock: document.getElementById("pinned-turn-prompt").getBoundingClientRect().bottom,
          end: document.getElementById("history").getBoundingClientRect().bottom,
        };
      });
      assert(geometry.top >= geometry.dock - 1 && geometry.bottom < (geometry.end + geometry.dock) / 2,
        "turn completion must keep its outcome visible below the pinned prompt, with room below it");
      if (width < 600) assert(geometry.actionTop > geometry.bottom, "the phone recap actions must wrap");
      return;
    }
    if (formatted) {
      const visible = await page.locator('[data-item-id="formatted"] pre').evaluate(pre => {
        const history = document.getElementById("history").getBoundingClientRect();
        const pin = document.getElementById("pinned-turn-prompt").getBoundingClientRect();
        const block = pre.getBoundingClientRect();
        const range = new Range();
        range.selectNodeContents(pre.querySelector("code").firstChild);
        return [...range.getClientRects()].some(rect => rect.width &&
          rect.top >= Math.max(history.top, pin.bottom, block.top) - 1 &&
          rect.bottom <= Math.min(history.bottom, block.bottom) + 1);
      });
      assert(visible, "the pinned prompt must leave a full line of reply text visible after the activity folds");
    } else if (oversized) {
      assert(before.summaryBottom < 0, "expanded activity should extend above this viewport");
      assert(after.summaryTop >= -1 && after.summaryBottom <= after.height + 1,
        "a complete activity summary line must remain visible");
      assert(after.summaryBottom < after.height / 2, "new output should have room below the summary");
      assert(Math.min(...tops) >= after.top - 1, "the viewport moved past the final visible line");
    } else {
      assert(tops.every(top => Math.abs(before.top - top) <= 1),
        `automatic collapse moved the viewport from ${before.top} through ${tops.join(", ")} px`);
      if (!shortHistory) assert(Math.abs(before.previous - after.previous) <= 1);
      if (mode === "following") {
        assert(after.height - after.summaryBottom >= (before.groupHeight - after.groupHeight) / 2);
      }
    }
    if (mode === "resize") {
      send("web/preferences/changed", { ...prefs.current, desktopPinTurnPrompt: true, mobilePinTurnPrompt: true });
      const pin = page.locator("#pinned-turn-prompt");
      await pin.waitFor();
      await page.setViewportSize({ width, height: 600 });
      const smaller = await measure();
      await page.setViewportSize({ width, height: 900 });
      const larger = await measure();
      const dock = await pin.evaluate(el => el.getBoundingClientRect().bottom -
        document.getElementById("history").getBoundingClientRect().top);
      assert(larger.height - smaller.height > 150, "the transcript viewport must grow");
      assert(Math.abs(larger.summaryTop - smaller.summaryTop) <= 1,
        `viewport grew from ${smaller.height} to ${larger.height} and moved the summary from ${smaller.summaryTop} to ${larger.summaryTop}`);
      assert(larger.summaryTop >= dock - 1 && larger.summaryBottom < larger.height / 2,
        "a full line of transcript must remain visible below the pinned prompt");
      await page.locator("#history").evaluate(el => {
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: -200, bubbles: true }));
        el.scrollTop -= 200;
      });
      await page.locator("#jump").click();
      const latest = await measure();
      assert(latest.gap <= 1 && latest.summaryBottom > latest.height / 2,
        "jumping to latest should release the reserved blank space");
      return;
    }
    send("item/agentMessage/delta", { itemId: "reply", delta: "First new line." });
    await page.getByText("First new line.", { exact: true }).waitFor({ state: "attached" });
    const short = await measure();
    assert(Math.abs(after.top - short.top) <= 1, "short output must consume blank space before scrolling");
    if (mode !== "older") {
      assert(short.replyBottom > after.summaryBottom + 1 && short.replyBottom < short.height,
        "new reply text must occupy the gap below the transcript");
    }
    if (mode === "following") {
      for (let n = 1; n <= 8; n++) {
        const line = `Progress ${n}.`;
        send("item/agentMessage/delta", { itemId: "reply", delta: "\n\n" + line });
        await page.getByText(line, { exact: true }).waitFor({ state: "attached" });
        const partial = await measure();
        assert(Math.abs(partial.top - short.top) <= 1,
          `a streamed paragraph moved the held viewport from ${short.top} to ${partial.top}`);
      }
    }
    send("item/agentMessage/delta", { itemId: "reply", delta: "\n\n" + ("The next output line.\n\n").repeat(64) });
    await page.waitForFunction(() => document.querySelector('[data-item-id="reply"]').innerText.includes("The next output line."));
    const long = await measure();
    assert(Math.abs(long.top - short.top) <= 1 && long.gap > 1,
      "overflowing the space after an automatic fold must keep the viewport still");
    assert(await page.locator("#jump").isVisible());
    if (mode === "older") {
      assert(Math.abs(before.previous - long.previous) <= 1);
    } else if (mode === "following" || shortHistory) {
      if (shortHistory) await page.locator("#jump").click();
      else {
        send("item/completed", { item: { id: "reply", type: "agentMessage", text: "Short final line." } });
        await page.getByText("Short final line.", { exact: true }).waitFor();
        const clamped = await measure();
        assert(clamped.gap <= 1 && clamped.top < long.top,
          "a shorter final snapshot must clamp the scroll position to the bottom");
        send("item/agentMessage/delta", { itemId: "next-reply", delta: "New output.\n\n".repeat(64) });
        await page.waitForFunction(() => document.querySelector('[data-item-id="next-reply"]'));
        const regrown = await measure();
        assert(Math.abs(clamped.top - regrown.top) <= 1 && regrown.gap > 1,
          "a browser clamp must not resume following");
        await page.locator("#history").press("End");
      }
      await page.waitForFunction(() => document.getElementById("jump").hidden);
      send("item/agentMessage/delta", { itemId: "resumed", delta: "More output.\n\n".repeat(16) });
      await page.waitForFunction(() => document.querySelector('[data-item-id="resumed"]'));
      const resumed = await measure();
      assert(resumed.top > long.top && resumed.gap <= 1, "scrolling to the end or choosing Latest must resume following");
    }
  } finally {
    await page.close();
  }
}

if (require.main === module)
  (async () => {
    const e = process.argv.includes("--webkit") ? webkit : chromium,
      b = await e.launch(
        e === chromium
          ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
          : {},
      );
    try {
      await run(b);
      for (const width of [1200, 390])
        for (const mode of ["following", "short-history", "oversized", "formatted", "scrollable-code", "recap", "resize", "older", "manual"])
          await checkCollapse(b, width, mode);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
