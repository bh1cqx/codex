const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000001";
const turnId = "working";
async function verify(browser) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const page = await context.newPage();
    const items = Array.from({ length: 60 }, (_, i) => ({
      id: `message-${i}`,
      type: "agentMessage",
      text: `An earlier update ${i}.`,
    }));
    items.push({ id: "reply", type: "agentMessage", text: "Current reply." });
    let socket;
    await fixture([threadId], ({ peer, id, method }) => {
      if (method !== "thread/resume") return false;
      socket = peer;
      peer.send(
        JSON.stringify({
          id,
          result: {
            thread: {
              id: threadId,
              name: "Touch reading",
              status: { type: "active" },
              canAcceptDirectInput: true,
            },
            initialTurnsPage: {
              data: [{ id: turnId, status: "inProgress", items }],
              nextCursor: null,
            },
          },
        }),
      );
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${threadId}#token=test`);
    const reply = page.locator('[data-item-id="reply"]');
    await reply.waitFor();
    const history = page.locator("#history");
    const geometry = () =>
      history.evaluate((n) => ({
        top: n.scrollTop,
        max: n.scrollHeight - n.clientHeight,
      }));
    const settle = () =>
      page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
    const stream = async (text) => {
      socket.send(
        JSON.stringify({
          method: "item/agentMessage/delta",
          params: { threadId, turnId, itemId: "reply", delta: `\n\n${text}` },
        }),
      );
      await reply
        .getByText(text, { exact: true })
        .waitFor({ state: "attached" });
      await settle();
    };
    const box = await history.boundingBox();
    const x = Math.round(box.x + box.width / 2),
      y = Math.round(box.y + box.height / 2);
    const input = await context.newCDPSession(page);
    const touch = (type, dy = 0) =>
      input.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: type === "touchEnd" ? [] : [{ x, y: y + dy }],
      });
    await settle();
    const before = await geometry();
    assert(Math.abs(before.top - before.max) <= 1);
    await touch("touchStart");
    await stream("New text while a finger is on the conversation.");
    const held = await geometry();
    assert(
      held.max > before.max,
      "The reply grew with the reader's finger down",
    );
    assert(
      Math.abs(held.top - before.top) <= 1,
      "The live reply moved under the reader's finger",
    );
    await touch("touchEnd");
    await settle();
    assert(
      Math.abs((await geometry()).top - held.max) <= 1,
      "A tap resumes following",
    );
    const start = await geometry();
    await history.evaluate((n) => {
      window.flingEnded = new Promise((resolve) =>
        n.addEventListener("scrollend", () => resolve(), { once: true }),
      );
    });
    await touch("touchStart");
    await touch("touchMove", 8);
    await stream("More text as the reader starts to drag.");
    await touch("touchMove", 40);
    await touch("touchMove", 70);
    await touch("touchEnd");
    await page.locator("#jump").waitFor();
    await stream("This update should stay below the reader.");
    assert(
      (await geometry()).top < start.top,
      "Dragging up the history pauses following after the finger lifts",
    );
    await page.evaluate(() => window.flingEnded);
    await page.locator("#jump").tap();
    await stream("Latest resumes following.");
    const latest = await geometry();
    assert(Math.abs(latest.top - latest.max) <= 1);
  } finally {
    await context.close();
  }
}
if (require.main === module)
  (async () => {
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    try {
      await verify(browser);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
