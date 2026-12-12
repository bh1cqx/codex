// Run with Playwright installed. The first two attempts to open this session fail.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000001";
const turn = {
  id: "selected-turn",
  status: "completed",
  items: [
    {
      id: "edit",
      type: "fileChange",
      status: "completed",
      changes: [
        {
          path: "notes.md",
          kind: { type: "update" },
          diff: "@@ -1 +1 @@\n-first\n+second\n",
        },
      ],
    },
  ],
};

async function verify(browser) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    let attempts = 0;
    const attached = [];
    await fixture([threadId], ({ peer, id, method, params }) => {
      function fail(message) {
        peer.send(JSON.stringify({ id, error: { code: -32000, message } }));
      }
      if (method === "thread/resume") {
        attached.push(params.threadId);
        attempts++;
        if (attempts <= 2) fail("The session could not be resumed.");
        else
          peer.send(
            JSON.stringify({
              id,
              result: {
                thread: {
                  id: threadId,
                  cwd: "/project",
                  status: { type: "idle" },
                  canAcceptDirectInput: true,
                },
                initialTurnsPage: { data: [turn], nextCursor: null },
              },
            }),
          );
        return true;
      }
      if (method === "thread/read" && attempts <= 2) {
        fail(`The session history is unavailable (attempt ${attempts}).`);
        return true;
      }
      return false;
    })(context);
    const page = await context.newPage();
    const route = `?thread=${threadId}&diff=notes.md&turn=${turn.id}&scope=turn`;
    await page.goto(`${origin}/${route}#token=test`);
    const panel = page.locator("#diff-panel[open]");
    const retry = panel.getByRole("button", { name: "Retry", exact: true });
    for (const n of [1, 2]) {
      await panel
        .getByText(`The session history is unavailable (attempt ${n}).`, {
          exact: true,
        })
        .waitFor();
      assert.equal(await panel.locator("#diff-empty").isVisible(), false);
      assert(await panel.locator("#diff-close").isVisible());
      await retry.click();
    }
    await panel
      .locator(".diff-file")
      .getByText("+second", { exact: true })
      .waitFor();
    assert.equal(new URL(page.url()).search, route);
    assert.equal(await retry.isVisible(), false);
    assert.deepEqual(attached, [threadId, threadId, threadId]);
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
