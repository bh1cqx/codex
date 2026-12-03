const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000001";
const turnId = "current";
const message =
  "Read this finished paragraph with a [guide](https://example.com/guide).\n\nCurrent answer with **bold** and text";
const rich = '[data-item-id="reply"] .rich';
async function verify(browser) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
  });
  try {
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
              name: "Stream fixture",
              cwd: "/project",
              status: { type: "active", activeFlags: [] },
              canAcceptDirectInput: true,
            },
            initialTurnsPage: {
              data: [
                {
                  id: turnId,
                  status: "inProgress",
                  items: [{ type: "agentMessage", id: "reply", text: message }],
                },
                {
                  id: "older",
                  status: "completed",
                  items: ["one", "two"].map((id) => ({
                    type: "commandExecution",
                    id,
                    command: "echo sample",
                    status: "completed",
                    aggregatedOutput: "sample",
                  })),
                },
              ],
              nextCursor: null,
            },
          },
        }),
      );
      return true;
    })(context);
    const page = await context.newPage();
    const notify = (method, params) =>
      socket.send(
        JSON.stringify({
          method,
          params: { threadId, turnId, itemId: "reply", ...params },
        }),
      );
    const append = (delta) => notify("item/agentMessage/delta", { delta });
    await page.goto(`${origin}/?thread=${threadId}&view=session#token=test`);
    await page.locator(rich).getByText("bold", { exact: true }).waitFor();
    await page.locator(rich).evaluate((body) => {
      window.finishedParagraph = body.firstElementChild;
      window.replyNode = body.parentElement;
      const range = document.createRange();
      range.setStart(body.firstElementChild.firstChild, 5);
      range.setEnd(body.firstElementChild.firstChild, 9);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      window.previousToolMutations = [];
      const observer = new MutationObserver((records) =>
        window.previousToolMutations.push(...records),
      );
      observer.observe(document.querySelector("#messages .activity-group"), {
        attributes: true,
        childList: true,
        subtree: true,
      });
    });
    append(" grows");
    await page
      .locator(rich)
      .getByText(/text grows/)
      .waitFor();
    assert.deepEqual(
      await page
        .locator(rich)
        .evaluate((body) => [
          body.parentElement === window.replyNode,
          body.firstElementChild === window.finishedParagraph,
          getSelection().toString(),
        ]),
      [true, true, "this"],
    );
    assert.equal(
      await page.evaluate(() => window.previousToolMutations.length),
      0,
    );
    await page.locator(rich).evaluate((body) => {
      const node = body.lastElementChild.lastChild;
      window.tail = node;
      const range = document.createRange();
      range.setStart(node, 5);
      range.setEnd(node, 9);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      window.selectedTail = getSelection().toString();
    });
    append(" again.\n\n[Local");
    await page.locator(rich).getByText("[Local", { exact: true }).waitFor();
    assert(
      await page.evaluate(
        () =>
          window.tail.isConnected &&
          getSelection().toString() === window.selectedTail,
      ),
    );
    append("](src/example.rs)");
    await page.locator(rich).getByRole("link", { name: "Local" }).waitFor();
    append("\n\n```sh\necho current");
    await page
      .locator(rich)
      .locator("pre")
      .getByText(/current/)
      .waitFor();
    append(" value\n```\n");
    await page.waitForFunction(
      () =>
        document.querySelector('[data-item-id="reply"] pre')?.textContent ===
        "echo current value\n",
    );
    notify("item/completed", {
      item: { id: "reply", type: "agentMessage", text: "Final replacement." },
    });
    await page
      .locator(rich)
      .getByText("Final replacement.", { exact: true })
      .waitFor();
    assert.equal(await page.locator(rich).getByRole("link").count(), 0);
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
      await verify(browser);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
