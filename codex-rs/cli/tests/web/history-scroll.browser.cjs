const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000001";
const otherThread = "00000000-0000-4000-8000-000000000002";
const turnId = "current";
const command = (id, status) => ({
  id,
  type: "commandExecution",
  command: "wc -l sample.txt",
  status,
  aggregatedOutput: "Checking the sample.",
});
const image =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAABgCAIAAADU7mYnAAAAZElEQVR4nO3OQQ0AIAwAselECzIQjAuOR5MK6Kx9vjL5QEhISKgeCAkJCdUDISEhoXogJCQkVA+EhISE6oGQkJBQPRASEhKqB0JCQkL1QEhISKgeCAkJCdUDISEhoXogJCT02AVwmnV46CaG5gAAAABJRU5ErkJggg==";

async function settle(page) {
  await page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
      ),
  );
}
async function expectBottom(page, stage) {
  await settle(page);
  const [automatic, manual] = await page.evaluate(() => {
    const history = document.getElementById("history");
    const geometry = () => {
      const tail = document
        .getElementById("messages")
        .getBoundingClientRect().bottom;
      const composer = document.querySelector(".composer-area");
      const status = document.getElementById("turn-status");
      return {
        top: history.scrollTop,
        gap:
          (status.hidden ? composer : status).getBoundingClientRect().top -
          tail,
      };
    };
    const before = geometry();
    history.scrollTop = history.scrollHeight;
    return [before, geometry()];
  });
  assert(
    manual.gap > 0,
    `${stage}: manual bottom leaves space before the composer`,
  );
  assert(
    Math.abs(automatic.top - manual.top) <= 1 &&
      Math.abs(automatic.gap - manual.gap) <= 1,
    `${stage}: automatic gap ${automatic.gap}px, manual gap ${manual.gap}px, scroll difference ${manual.top - automatic.top}px`,
  );
}
async function verify(browser, width) {
  const phone = width === 390;
  const context = await browser.newContext({
    viewport: { width, height: phone ? 844 : 820 },
    hasTouch: phone,
    isMobile: phone,
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  try {
    let connection,
      prepend,
      queue = [];
    const items = Array.from({ length: 26 }, (_, n) => ({
      id: `prior-${n}`,
      type: "agentMessage",
      phase: "commentary",
      text: `Review section ${n} for expected behavior.`,
    }));
    const active = command("call", "inProgress");
    items.push(command("earlier-call", "completed"), active);
    await fixture([threadId, otherThread], ({ peer, id, method, params }) => {
      connection = peer;
      let result;
      if (method === "thread/resume")
        result = {
          thread: {
            id: params.threadId,
            name: "Reading fixture",
            status: { type: "active" },
            canAcceptDirectInput: true,
          },
          initialTurnsPage: {
            data: [
              {
                id: turnId,
                status: "inProgress",
                startedAt: Math.floor(Date.now() / 1000) - 200,
                items,
              },
            ],
            nextCursor: params.threadId === threadId ? "previous" : null,
          },
        };
      else if (method === "thread/turns/list" && params.cursor === "previous") {
        prepend = () =>
          peer.send(
            JSON.stringify({
              id,
              result: {
                data: [
                  {
                    id: "older-turn",
                    status: "completed",
                    items: [
                      {
                        id: "earlier-text",
                        type: "agentMessage",
                        phase: "final_answer",
                        text: "Earlier section of the report.",
                      },
                    ],
                  },
                ],
                nextCursor: null,
              },
            }),
          );
        return true;
      } else if (method === "thread/queue/list")
        result = { data: queue, nextCursor: null };
      else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    await page.addInitScript((source) => {
      const property = Object.getOwnPropertyDescriptor(
        HTMLImageElement.prototype,
        "src",
      );
      Object.defineProperty(HTMLImageElement.prototype, "src", {
        ...property,
        set(value) {
          if (value === source)
            window.finishImage = () => property.set.call(this, value);
          else property.set.call(this, value);
        },
      });
    }, image);
    const notify = (method, params = {}) =>
      connection.send(
        JSON.stringify({ method, params: { threadId, turnId, ...params } }),
      );
    const history = page.locator("#history"),
      call = page.locator('[data-item-id="call"]'),
      old = page.locator('[data-item-id="earlier-call"]');
    const latest = page.getByRole("button", { name: "Latest", exact: true }),
      queued = page.locator("#queued");
    const scroll = () => history.evaluate((n) => n.scrollTop);
    const stream = async (mark) => {
      notify("item/commandExecution/outputDelta", {
        itemId: "call",
        delta: "\n" + mark,
      });
      await call.locator(".command-output").filter({ hasText: mark }).waitFor();
    };
    await page.goto(`${origin}/?thread=${threadId}#token=test`);
    await call.locator(".command-output").waitFor();
    await page.getByText("Working", { exact: true }).last().waitFor();
    await expectBottom(page, "active group opened");
    await stream("Read the first section.");
    await expectBottom(page, "streamed output");
    queue = [
      {
        id: "queued",
        clientUserMessageId: "queued-message",
        input: [{ type: "text", text: "Review another section." }],
      },
    ];
    notify("thread/queue/changed");
    await queued.waitFor();
    await expectBottom(page, "queue arrived");
    const toggle = (locator) => (phone ? locator.tap() : locator.click());
    await toggle(queued.locator("summary"));
    await queued.locator("li").waitFor();
    await expectBottom(page, "expanded queue");
    await page.setViewportSize({ width, height: phone ? 720 : 700 });
    await expectBottom(page, "resized viewport");
    await toggle(queued.locator("summary"));
    await expectBottom(page, "collapsed queue");
    for (const distance of [24, 160]) {
      const box = await history.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      const atBottom = await scroll();
      if (phone && browser.browserType().name() === "webkit") {
        // Mobile WebKit's Playwright input API supports taps but has no wheel or swipe.
        await history.evaluate((el, delta) => el.scrollBy(0, -delta), distance);
      } else {
        await page.mouse.wheel(0, -distance);
      }
      await page.waitForFunction(
        ({ atBottom, distance }) =>
          Math.abs(
            document.getElementById("history").scrollTop - atBottom + distance,
          ) <= 1,
        { atBottom, distance },
      );
      await settle(page);
      const reading = await scroll();
      await stream(`New output while reading ${distance}.`);
      await settle(page);
      const afterStream = await scroll();
      assert(
        Math.abs(afterStream - reading) <= 1,
        `Streaming moved a reader ${distance}px from the bottom from ${reading}px to ${afterStream}px`,
      );
      if (distance === 160) {
        const header = await old.locator(":scope > summary").boundingBox();
        const point = { x: header.x + 12, y: header.y + header.height / 2 };
        assert(
          await page.evaluate(
            ({ x, y }) =>
              document.elementFromPoint(x, y)?.closest("summary")?.parentElement
                .dataset.itemId === "earlier-call",
            point,
          ),
          "Earlier tool is visible at the reader’s current position",
        );
        if (phone) await page.touchscreen.tap(point.x, point.y);
        else await page.mouse.click(point.x, point.y);
        await old.locator(".command-output").waitFor();
        await settle(page);
        assert(
          Math.abs((await scroll()) - reading) <= 1,
          "Opening earlier output preserves the reader’s position",
        );
        assert(await latest.isVisible());
        const anchor = page.locator('[data-item-id="prior-25"]');
        const before = (await anchor.boundingBox()).y;
        prepend();
        await page
          .locator('[data-item-id="earlier-text"]')
          .waitFor({ state: "attached" });
        await settle(page);
        const after = (await anchor.boundingBox()).y;
        assert(
          Math.abs(after - before) <= 1,
          `Prepending an older page moved the anchor from ${before}px to ${after}px`,
        );
      }
      await toggle(latest);
      await expectBottom(page, "Latest resumes following");
      assert(!(await latest.isVisible()));
    }
    notify("item/started", {
      item: {
        id: "photo",
        type: "userMessage",
        content: [
          { type: "text", text: "Check this sample." },
          { type: "image", url: image },
        ],
      },
    });
    const img = page.locator('[data-item-id="photo"] img');
    await img.waitFor({ state: "attached" });
    await expectBottom(page, "attached message");
    await page.evaluate(() => {
      window.finishImage();
    });
    await page.waitForFunction(
      () =>
        document.querySelector('[data-item-id="photo"] img').naturalHeight ===
        96,
    );
    await expectBottom(page, "late image decode");
    notify("item/completed", {
      item: { ...active, status: "completed", exitCode: 0 },
    });
    await page.waitForFunction(
      () => !document.querySelector('[data-item-id="call"]').open,
    );
    await expectBottom(page, "completed tool folded");
    notify("turn/completed", {
      turn: { id: turnId, status: "completed", items: [] },
    });
    notify("thread/status/changed", { status: { type: "idle" } });
    await page.locator("#turn-status").waitFor({ state: "hidden" });
    await expectBottom(page, "working status removed");
    await history.evaluate((el) => el.scrollBy(0, -180));
    await latest.waitFor();
    await toggle(page.getByRole("button", { name: "Sessions", exact: true }));
    await toggle(page.locator(`.session-row[data-thread-id="${otherThread}"]`));
    await call.locator(".command-output").waitFor();
    await page.waitForFunction(
      () => !document.getElementById("turn-status").hidden,
    );
    await expectBottom(page, "switching from a scrolled-back session");
    assert(!(await latest.isVisible()));
  } finally {
    await context.close();
  }
}
if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const browser = await engine.launch(
      engine === chromium
        ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
        : {},
    );
    try {
      for (const width of [390, 1280]) await verify(browser, width);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
module.exports = { verify };
