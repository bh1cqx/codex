// Run with Playwright installed. Response gates reproduce a slow daemon without timing thresholds.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const ids = [
  "00000000-0000-4000-8000-000000000001",
  "00000000-0000-4000-8000-000000000002",
];
function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function turn(name) {
  return {
    id: `turn-${name}`,
    status: "completed",
    items: [{ id: `item-${name}`, type: "agentMessage", text: name }],
  };
}
async function run(b) {
  const ctx = await b.newContext({ viewport: { width: 1300, height: 850 } });
  try {
    const page = await ctx.newPage(),
      oldResume = deferred(),
      newResume = deferred(),
      older = deferred(),
      submitted = [],
      requests = [];
    const handle = ({ peer, id, method, params }) => {
      requests.push(method);
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "thread/resume") {
        (params.threadId === ids[0] ? oldResume : newResume).resolve({
          limit: params.initialTurnsPage.limit,
          reply: () =>
            reply({
              thread: {
                id: params.threadId,
                cwd: "/project",
                status: { type: "idle" },
                canAcceptDirectInput: true,
              },
              initialTurnsPage: {
                data: [
                  turn(
                    params.threadId === ids[0]
                      ? "Obsolete reply"
                      : "Newest reply",
                  ),
                ],
                nextCursor: params.threadId === ids[1] ? "recent" : null,
              },
            }),
        });
        return true;
      }
      if (method === "thread/turns/list" && params.cursor === "recent") {
        older.resolve({
          limit: params.limit,
          reply: () =>
            reply({ data: [turn("Earlier reply")], nextCursor: null }),
        });
        return true;
      }
      if (method === "turn/start") {
        submitted.push({ id: params.threadId, text: params.input[0].text });
        reply({ turn: { id: "submitted", items: [], status: "inProgress" } });
        return true;
      }
      return false;
    };
    await fixture(ids, handle)(page);
    await page.addInitScript(() => {
      const originalSend = WebSocket.prototype.send;
      WebSocket.prototype.send = function (value) {
        const req = JSON.parse(value);
        if (
          req.method === "thread/turns/list" &&
          req.params.cursor === "recent"
        )
          window.recentPageStartedWithVisibleTurn = Boolean(
            document.querySelector(
              '#messages [data-item-id="item-Newest reply"]',
            ),
          );
        return originalSend.call(this, value);
      };
    });
    await page.goto(origin + `/?thread=${ids[0]}#token=test`);
    const next = page.locator(`[data-thread-id="${ids[1]}"]`);
    await next.waitFor();
    const box = page.locator("#message");
    // Type before the next animation frame can repaint the composer for the new row.
    await next.evaluate((row) => {
      row.click();
      const field = document.getElementById("message");
      field.value = "Draft intended for second thread";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.deepEqual(
      await page.evaluate(
        (ids) => ids.map((id) => sessionStorage.getItem(`codex-draft:${id}`)),
        ids,
      ),
      [null, "Draft intended for second thread"],
    );
    assert(await page.locator("#send").isDisabled());
    await box.press("Control+Enter");
    assert.deepEqual(submitted, []);
    const old = await oldResume.promise;
    assert.equal(
      requests.find((s) => s === "thread/list" || s === "thread/resume"),
      "thread/resume",
    );
    const current = await Promise.race([
      newResume.promise,
      new Promise((_, reject) => {
        const t = setTimeout(
          () =>
            reject(
              Error("second resume waited for response to obsolete selection"),
            ),
          3000,
        );
        t.unref();
      }),
    ]);
    assert.equal(current.limit, 1);
    // Hold the foreground renderer's next frame, allowing socket messages and tasks to run.
    await page.evaluate(() => {
      const original = window.requestAnimationFrame;
      const pending = [];
      window.requestAnimationFrame = (callback) => {
        window.attachFramePending = true;
        return pending.push(callback);
      };
      window.releaseAttachFrame = () => {
        window.requestAnimationFrame = original;
        for (const callback of pending) original(callback);
      };
    });
    current.reply();
    // Wait until the native response handler has scheduled the frame, then allow queued tasks to drain.
    await page.waitForFunction(
      () =>
        window.recentPageStartedWithVisibleTurn !== undefined ||
        window.attachFramePending,
      undefined,
      { polling: 10, timeout: 3000 },
    );
    await page.evaluate(() => new Promise((done) => setTimeout(done, 20)));
    assert.equal(
      await page.evaluate(() => window.recentPageStartedWithVisibleTurn),
      undefined,
    );
    await page.evaluate(() => window.releaseAttachFrame());
    await page
      .locator("#messages")
      .getByText("Newest reply", { exact: true })
      .waitFor();
    const rest = await older.promise;
    assert.equal(rest.limit, 7);
    assert(await page.evaluate(() => window.recentPageStartedWithVisibleTurn));
    assert.equal(await box.inputValue(), "Draft intended for second thread");
    assert(!(await page.locator("#send").isDisabled()));
    old.reply();
    await box.press("Control+Enter");
    await page.waitForFunction(
      () => document.getElementById("message").value === "",
    );
    assert.deepEqual(submitted, [
      { id: ids[1], text: "Draft intended for second thread" },
    ]);
    rest.reply();
    await page
      .locator("#messages")
      .getByText("Earlier reply", { exact: true })
      .waitFor();
    assert.deepEqual(
      await page
        .locator("#messages [data-item-type=agentMessage] p")
        .allTextContents(),
      ["Earlier reply", "Newest reply"],
    );
    assert.equal(new URL(page.url()).searchParams.get("thread"), ids[1]);
  } finally {
    await ctx.close();
  }
}
if (require.main === module)
  (async () => {
    const b = await chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    try {
      await run(b);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
