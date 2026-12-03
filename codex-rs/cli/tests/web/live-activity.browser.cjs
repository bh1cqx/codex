// Native app-server snapshots and notifications, isolated from local sessions.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000010";
const tool = (id, startedAtMs) => ({
  type: "commandExecution",
  id,
  command: `check ${id}`,
  cwd: "/fixture",
  status: "inProgress",
  startedAtMs,
  aggregatedOutput: "",
});

async function run(browser, mobile) {
  const context = await browser.newContext({
    viewport: { width: mobile ? 320 : 1280, height: 760 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const page = await context.newPage();
    const first = tool("a", 10),
      old = tool("old", 5),
      second = tool("b", 20);
    const historical = { id: "previous", status: "completed", items: [old] };
    const done = {
      ...tool("restored-done", 5),
      status: "completed",
      exitCode: 0,
    };
    let peer,
      snapshot = { id: "live", status: "inProgress", items: [done, first] };
    await fixture([id], (frame) => {
      if (frame.method !== "thread/resume") return false;
      peer = frame.peer;
      peer.send(
        JSON.stringify({
          id: frame.id,
          result: {
            thread: {
              id,
              name: "Activity fixture",
              cwd: "/fixture",
              canAcceptDirectInput: true,
              status: { type: "active" },
            },
            initialTurnsPage: {
              data: [snapshot, historical],
              nextCursor: null,
            },
          },
        }),
      );
      return true;
    })(page);
    const notify = (method, params) =>
      peer.send(
        JSON.stringify({
          method,
          params: { threadId: id, turnId: "live", ...params },
        }),
      );
    const start = (item) => notify("item/started", { item });
    const finish = (item) => notify("item/completed", { item });
    const row = (id) => page.locator(`#messages .tool[data-item-id="${id}"]`);
    async function expectRow(id, open, live) {
      await page.waitForFunction(
        ({ id, open, live }) => {
          const n = document.querySelector(
            `#messages .tool[data-item-id="${id}"]`,
          );
          return n?.open === open && n.hasAttribute("data-live") === live;
        },
        { id, open, live },
      );
    }
    const group = page.locator("#messages .activity-group").last();
    async function expectGroup(open, live) {
      await page.waitForFunction(
        ({ open, live }) => {
          const n = [
            ...document.querySelectorAll("#messages .activity-group"),
          ].at(-1);
          return n?.open === open && n.hasAttribute("data-live") === live;
        },
        { open, live },
      );
    }
    await page.goto(`${origin}/?thread=${id}#token=test`);
    await expectRow("a", true, true);
    await expectRow("old", false, false);
    await row("a")
      .locator(".command")
      .getByText("check a", { exact: true })
      .waitFor();
    start(second);
    await expectGroup(true, true);
    await expectRow("a", false, false);
    await expectRow("b", true, true);
    notify("item/commandExecution/outputDelta", {
      itemId: "a",
      delta: "First command is still busy.\n",
    });
    notify("item/commandExecution/outputDelta", {
      itemId: "b",
      delta: "Second command output.\n",
    });
    await row("b")
      .locator(".command-output")
      .getByText("Second command output.")
      .waitFor();
    await row("b")
      .locator(".command-output")
      .evaluate((output) => {
        window.currentOutput = output.firstChild;
        const range = new Range();
        range.setStart(window.currentOutput, 0);
        range.setEnd(window.currentOutput, 6);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      });
    notify("item/commandExecution/outputDelta", {
      itemId: "b",
      delta: "New output while selected.\n",
    });
    await row("b")
      .locator(".command-output")
      .getByText("New output while selected.", { exact: false })
      .waitFor();
    assert.deepEqual(
      await page.evaluate(() => [
        window.currentOutput.isConnected,
        getSelection().toString(),
      ]),
      [true, "Second"],
    );
    await expectRow("a", false, false);
    await row("b").locator("summary").press("Enter");
    await expectRow("b", false, true);
    notify("item/commandExecution/outputDelta", {
      itemId: "b",
      delta: "Another line.\n",
    });
    await expectRow("b", false, true);
    const third = {
      type: "dynamicToolCall",
      id: "call",
      tool: "lookup",
      arguments: { key: "sample" },
      status: "inProgress",
      startedAtMs: 30,
    };
    start(third);
    await expectRow("call", true, true);
    await group.locator(":scope > summary").press("Enter");
    await expectGroup(false, true);
    finish({
      ...third,
      status: "failed",
      success: false,
      contentItems: [{ type: "inputText", text: "Missing fixture." }],
    });
    await expectRow("call", false, false);
    await expectRow("b", false, true);
    await expectGroup(false, true);
    await group.locator(":scope > summary").press("Enter");
    await expectGroup(true, true);
    await row("call")
      .locator(".tool-meta")
      .getByText(/failed/i)
      .waitFor();
    await row("call").locator("summary").press("Enter");
    await expectRow("call", true, false);
    finish({ ...second, status: "completed", exitCode: 0 });
    await expectRow("a", true, true);
    await expectRow("call", true, false);
    finish({ ...first, status: "completed", exitCode: 0 });
    await expectRow("a", false, false);
    await expectGroup(true, false);
    const search = { type: "webSearch", id: "web", query: "fixture" };
    start(search);
    await expectRow("web", true, true);
    start(tool("restored-done", 5));
    notify("item/started", {
      item: {
        type: "reasoning",
        id: "after-replay",
        summary: ["received"],
        content: [],
      },
    });
    await row("after-replay").waitFor({ state: "attached" });
    await row("restored-done")
      .locator(".tool-meta")
      .getByText(/Exit 0/)
      .waitFor();
    finish(search);
    await expectRow("web", false, false);
    start(search);
    await expectRow("web", false, false);
    start(tool("unfinished", 40));
    await expectRow("unfinished", true, true);
    notify("turn/completed", {
      turn: { id: "live", status: "interrupted", items: [] },
    });
    await expectRow("unfinished", false, false);
    assert.equal(await page.locator("#messages .tool[data-live]").count(), 0);
    const last = tool("returned", 50);
    snapshot = { id: "live", status: "inProgress", items: [last] };
    peer.close();
    await expectRow("returned", true, true);
    await row("returned").locator("summary").press("Enter");
    await expectRow("returned", false, true);
    peer.close();
    await page.getByText("Reconnecting", { exact: true }).waitFor();
    await expectRow("returned", false, true);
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
      await run(browser, false);
      await run(browser, true);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
