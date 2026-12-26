const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1280, height: 800 },
    isMobile: touch,
    hasTouch: touch,
  });
  const threadId = "00000000-0000-4000-8000-000000000001";
  const turnId = "saved-turn";
  const item = {
    type: "commandExecution",
    id: "saved-command",
    command: "echo report",
    cwd: "/project",
    commandActions: [],
    status: "completed",
    exitCode: 0,
    completedAtMs: 1000,
    aggregatedOutput: null,
    webOutputDeferred: true,
    webOutputTail: "Saved result",
  };
  const reads = [];
  let finish;
  const activate = (node) => (touch ? node.tap() : node.click());
  try {
    await fixture([threadId], ({ id, method, params, peer }) => {
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "test/0.178.0" });
      else if (method === "thread/resume") {
        assert.equal(params.initialTurnsPage.webToolOutput, true);
        send({
          thread: {
            id: threadId,
            name: "Saved report",
            cwd: "/project",
            status: { type: "idle" },
            historyMode: "paginated",
          },
          initialTurnsPage: {
            data: [
              {
                id: turnId,
                status: "completed",
                items: [
                  {
                    type: "userMessage",
                    id: "u",
                    content: [{ type: "text", text: "Run the report." }],
                  },
                  item,
                  { type: "agentMessage", id: "a", text: "Report ready." },
                ],
              },
            ],
            nextCursor: null,
          },
        });
      } else if (method === "thread/items/read") {
        reads.push(params);
        if (reads.length === 1)
          peer.send(
            JSON.stringify({
              id,
              error: {
                code: -1,
                message: "Saved result temporarily unavailable",
              },
            }),
          );
        else
          finish = () =>
            send({
              data: [
                {
                  turnId,
                  item: {
                    ...item,
                    webOutputDeferred: undefined,
                    aggregatedOutput: "Original output\nSaved result",
                  },
                },
              ],
            });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + threadId + "#token=test");
    const details = page.locator('.tool[data-item-id="saved-command"]');
    await details.waitFor({ state: "attached" });
    const group = details.locator(
      "xpath=ancestor::details[contains(@class,'activity-group')][1]",
    );
    if ((await group.count()) && (await group.getAttribute("open")) === null)
      await activate(group.locator(":scope > summary"));
    if ((await details.getAttribute("open")) === null)
      await activate(details.locator(":scope > summary"));
    assert.equal(reads.length, 0);
    await activate(details.getByRole("button", { name: "Load saved output" }));
    await expect(details.getByRole("status")).toContainText(
      "Saved result temporarily unavailable",
    );
    await activate(details.getByRole("button", { name: "Retry saved output" }));
    await expect(
      details.getByRole("button", { name: "Loading saved output…" }),
    ).toBeDisabled();
    assert.deepEqual(
      reads,
      Array(2).fill({ threadId, turnId, itemIds: [item.id] }),
    );
    const command = details.locator(".command");
    const selected = await command.evaluate((pre) => {
      const range = document.createRange();
      range.selectNodeContents(pre);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return selection.toString();
    });
    assert(selected.includes("echo report"));
    finish();
    await expect(details.locator(".command-output")).toHaveText(
      "Original output\nSaved result",
    );
    assert.equal(await page.evaluate(() => getSelection().toString()), selected);
    await activate(details.locator(":scope > summary"));
    await activate(details.locator(":scope > summary"));
    await expect(
      details.getByRole("button", { name: /Load saved|Retry saved/ }),
    ).toHaveCount(0);
    assert.equal(reads.length, 2);
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) await verify(browser, touch);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
