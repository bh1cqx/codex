// Settled geometry misses a lazy tool body opening a frame after the transcript follows it.
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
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
async function run(browser) {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const p = await ctx.newPage();
    let socket;
    await fixture([id], ({ peer, id: request, method }) => {
      if (method !== "thread/resume") return false;
      socket = peer;
      const items = Array.from({ length: 32 }, (_, n) => ({
        id: `m${n}`,
        type: "agentMessage",
        text: `Previous answer ${n}. ` + "Recorded text. ".repeat(16),
      }));
      peer.send(
        JSON.stringify({
          id: request,
          result: {
            thread: {
              id,
              name: "Follow fixture",
              cwd: "/fixture",
              canAcceptDirectInput: true,
              status: { type: "active" },
            },
            initialTurnsPage: {
              data: [{ id: turnId, status: "inProgress", items }],
              nextCursor: null,
            },
          },
        }),
      );
      return true;
    })(p);
    await p.goto(`${origin}/?thread=${id}#token=test`);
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
      const bottom = () =>
        history.scrollHeight - history.clientHeight - history.scrollTop;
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
    const send = (method, params) =>
      socket.send(
        JSON.stringify({ method, params: { threadId: id, turnId, ...params } }),
      );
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
    for (const { at, after, phase } of data) {
      assert(
        Math.abs(at) <= 1,
        `rAF during ${phase} left ${at}px below the viewport`,
      );
      if (after !== undefined)
        assert(
          Math.abs(after) <= 1,
          `The following task during ${phase} left ${after}px below the viewport`,
        );
    }
  } finally {
    await ctx.close();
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
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
