const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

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
if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const b = await engine.launch(
      engine === chromium
        ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
        : {},
    );
    try {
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
