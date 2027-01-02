// Native app-server snapshots and notifications, isolated from local sessions.
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000010";
const otherId = "00000000-0000-4000-8000-000000000011";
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
    const resizeErrors = [];
    page.on("pageerror", (error) => {
      if (error.message.includes("ResizeObserver loop")) resizeErrors.push(error.message);
    });
    const first = {
        ...tool("a", 10),
        cwd: "/studio" + "/exhibits/seasonal-visitor-guides".repeat(8),
      },
      old = tool("old", 5),
      second = { ...tool("b", 20), cwd: undefined };
    const historical = { id: "previous", status: "completed", items: [old] };
    const done = {
      ...tool("restored-done", 5),
      status: "completed",
      exitCode: 0,
    };
    let peer,
      snapshot = { id: "live", status: "inProgress", items: [done, first] };
    await fixture([id, otherId], (frame) => {
      if (frame.method !== "thread/resume") return false;
      peer = frame.peer;
      peer.send(
        JSON.stringify({
          id: frame.id,
          result: {
            thread: {
              id: frame.params.threadId,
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
    const outputLines = (start, count) =>
      Array.from({ length: count }, (_, i) => `Output ${start + i}\n`).join("");
    const outputDelta = (itemId, delta) =>
      notify("item/commandExecution/outputDelta", { itemId, delta });
    const atOutputEnd = (itemId) =>
      page.waitForFunction(
        (id) => {
          const pre = document.querySelector(
            `[data-item-id="${id}"] .command-output`,
          );
          return (
            pre?.clientHeight > 0 &&
            pre.scrollHeight > pre.clientHeight &&
            pre.scrollHeight - pre.clientHeight - pre.scrollTop <= 1
          );
        },
        itemId,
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
    outputDelta("a", "Output: " + "v".repeat(58) + "\n" + outputLines(1, 70));
    await atOutputEnd("a");
    if (mobile) {
      const wrap = row("a").getByRole("button", { name: "Wrap lines", exact: true });
      await wrap.waitFor();
      await page.setViewportSize({ width: 1360, height: 760 });
      await wrap.waitFor({ state: "hidden" });
      await page.setViewportSize({ width: 320, height: 760 });
      await wrap.waitFor();
      await page.evaluate(() => new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      ));
    }
    assert.deepEqual(resizeErrors, [], "Changing command width must settle without a resize observation loop");
    const firstOutput = row("a").locator(".command-output");
    await firstOutput.evaluate((pre) => {
      pre.scrollTop = 80;
    });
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
    const output = row("b").getByRole("region", { name: "Command output" });
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: (text) => { window.copiedCommandOutput = text; } },
        configurable: true,
      });
    });
    const copyOutput = row("b").getByRole("button", { name: "Copy command output" });
    await row("b").getByRole("button", { name: "Send command output to Slack" }).waitFor();
    async function checkOutputLayout() {
      const layout = await copyOutput.evaluate((button) => {
        const body = button.parentElement;
        const command = body.querySelector(".command").getBoundingClientRect();
        const output = body.querySelector(".command-output").getBoundingClientRect();
        const style = getComputedStyle(body);
        const contentWidth = body.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        const controls = [...body.querySelectorAll(".output-copy, .output-slack, .output-wrap:not([hidden])")]
          .map((node) => node.getBoundingClientRect());
        return {
          onHeader: controls.every((r) => command.top < r.bottom && r.top < command.bottom && command.right <= r.left + 1),
          below: output.top >= Math.max(command.bottom, ...controls.map((r) => r.bottom)),
          fullWidth: Math.abs(output.width - contentWidth) <= 1,
          usableOnTouch: controls.every((r) => r.width >= 44 && r.height >= 44),
        };
      });
      assert(layout.onHeader && layout.below && layout.fullWidth, "Controls share the command row above full-width output");
      if (mobile) assert(layout.usableOnTouch, "Each visible output control has a 44px touch target");
    }
    await checkOutputLayout();
    await output.press("Tab");
    assert(await copyOutput.evaluate((button) => button === document.activeElement));
    if (mobile) await copyOutput.tap();
    else await copyOutput.click();
    assert.equal(await page.evaluate(() => window.copiedCommandOutput), "Second command output.\n");
    await output.focus();
    for (const marker of [{ isComposing: true }, { keyCode: 229 }]) {
      const accepted = await output.evaluate((pre, marker) =>
        pre.dispatchEvent(new KeyboardEvent("keydown", {
          key: "a", ctrlKey: true, bubbles: true, cancelable: true, ...marker,
        })), marker);
      assert(accepted, "Select All intercepted text composition");
    }
    await output.press(mobile ? "Meta+a" : "Control+a");
    const copied = await output.evaluate((pre) => {
      const clipboardData = new DataTransfer();
      pre.dispatchEvent(
        new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData }),
      );
      return clipboardData.getData("text/plain");
    });
    assert.equal(copied, "Second command output.\n");
    await output.evaluate(() => getSelection().removeAllRanges());
    const wrap = row("b").getByRole("button", { name: "Wrap lines", exact: true });
    assert(await wrap.isHidden());
    const diagnostic = "diagnostic=" + "0123456789abcdef".repeat(30) + "\t東京\n\n";
    outputDelta("b", diagnostic);
    await wrap.waitFor();
    await checkOutputLayout();
    if (mobile) await wrap.tap();
    else await wrap.press("Space");
    assert.equal(await wrap.getAttribute("aria-pressed"), "true");
    assert(await output.evaluate((pre) => pre.scrollWidth <= pre.clientWidth + 1));
    await copyOutput.click();
    assert.equal(await page.evaluate(() => window.copiedCommandOutput), "Second command output.\n" + diagnostic);
    if (mobile) await wrap.tap();
    else await wrap.press("Enter");
    assert.equal(await wrap.getAttribute("aria-pressed"), "false");
    assert(await output.evaluate((pre) => pre.scrollWidth > pre.clientWidth));
    outputDelta("b", outputLines(1, 80));
    await atOutputEnd("b");
    await output.evaluate((pre) => {
      pre.scrollTop = 25;
    });
    outputDelta("b", outputLines(81, 8));
    await output.getByText("Output 88", { exact: false }).waitFor();
    assert.equal(await output.evaluate((pre) => pre.scrollTop), 25);
    await output.evaluate((pre) => {
      pre.scrollTop = pre.scrollHeight;
    });
    outputDelta("b", outputLines(89, 8));
    await output.getByText("Output 96", { exact: false }).waitFor();
    await atOutputEnd("b");
    await row("b")
      .locator(".command-output")
      .evaluate((output) => {
        window.currentOutput = output.firstChild;
        const prefix = window.currentOutput.data, startsWith = String.prototype.startsWith;
        const rects = Range.prototype.getClientRects;
        let reads = 0, selectionReads = 0;
        String.prototype.startsWith = function (search, ...args) {
          if (search === prefix) reads++;
          return startsWith.call(this, search, ...args);
        };
        Range.prototype.getClientRects = function () {
          if (this.startContainer === window.currentOutput) selectionReads++;
          return rects.call(this);
        };
        window.finishAppendCheck = () => {
          String.prototype.startsWith = startsWith;
          Range.prototype.getClientRects = rects;
          return [reads, selectionReads];
        };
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
    assert.deepEqual(await page.evaluate(() => window.finishAppendCheck()), [0, 0],
      "A live append must preserve the displayed prefix and selection without measuring them");
    await expectRow("a", false, false);
    await row("b").locator("summary").press("Enter");
    await expectRow("b", false, true);
    const hiddenOutput = row("b").locator(".command-output");
    const beforeHidden = await hiddenOutput.textContent();
    notify("item/commandExecution/outputDelta", {
      itemId: "b",
      delta: "Another line.\n",
    });
    await group.locator(".activity-latest").getByText(/Another line/).waitFor();
    assert.equal(await hiddenOutput.textContent(), beforeHidden);
    await row("b").locator("summary").press("Enter");
    await output.getByText(/Another line/).waitFor();
    await group.locator(":scope > summary").press("Enter");
    await expectGroup(false, true);
    outputDelta("b", "While group is closed.\n");
    await group.locator(".activity-latest").getByText(/While group is closed/).waitFor();
    const shown = beforeHidden + "Another line.\n";
    assert.equal(await hiddenOutput.textContent(), shown);
    const corrected = shown.replace("Second command", "Updated result");
    assert.equal(corrected.length, shown.length);
    start({ ...second, aggregatedOutput: corrected });
    await group.locator(".activity-latest").getByText(/Another line/).waitFor();
    assert.equal(await hiddenOutput.textContent(), shown);
    // A stream frame can render after opening but before the native toggle event.
    await group.evaluate(box => {
      box.addEventListener("toggle", event => event.stopImmediatePropagation(), { capture: true, once: true });
      box.querySelector(":scope > summary").click();
    });
    outputDelta("b", "Just reopened.\n");
    await output.getByText(/Just reopened/).waitFor();
    await group.dispatchEvent("toggle");
    assert.equal(await output.textContent(), corrected + "Just reopened.\n");
    await row("b").locator("summary").press("Enter");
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
    // The enclosing group's native toggle can arrive after the command restored its scroll.
    await group.dispatchEvent("toggle");
    assert.equal(await firstOutput.evaluate((pre) => pre.scrollTop), 80);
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
    const columns = Array.from({ length: 20 }, (_, i) => `column-${i}`).join(
      "  ",
    );
    const wideLine = (i) => `Entry ${i}  ${columns}\n`;
    const last = {
      ...tool("returned", 50),
      aggregatedOutput: Array.from({ length: 80 }, (_, i) =>
        wideLine(i + 2),
      ).join(""),
    };
    snapshot = { id: "live", status: "inProgress", items: [last] };
    peer.close();
    await expectRow("returned", true, true);
    await atOutputEnd("returned");
    await row("returned").locator("summary").press("Enter");
    await expectRow("returned", false, true);
    peer.close();
    await page.getByText("Reconnecting", { exact: true }).waitFor();
    await expectRow("returned", false, true);
    await row("returned").locator("summary").press("Enter");
    await atOutputEnd("returned");
    const returnedOutput = row("returned").locator(".command-output");
    const reading = () =>
      returnedOutput.evaluate((pre) => {
        const selection = getSelection();
        return {
          left: pre.scrollLeft,
          top: pre.scrollTop,
          excerpt: selection.toString(),
          anchor: selection.anchorOffset,
          focus: selection.focusOffset,
          column: selection.rangeCount
            ? selection.getRangeAt(0).getBoundingClientRect().left -
              pre.getBoundingClientRect().left
            : null,
          inset: selection.rangeCount
            ? selection.getRangeAt(0).getBoundingClientRect().top -
              pre.getBoundingClientRect().top
            : null,
        };
      });
    await returnedOutput.focus();
    assert(await returnedOutput.evaluate((pre) => document.activeElement === pre));
    await returnedOutput.evaluate((pre) => {
      pre.scrollTo(200, 0);
      const text = pre.firstChild;
      const start = text.data.indexOf("column-4");
      getSelection().setBaseAndExtent(text, start + 8, text, start);
    });
    const before = await reading();
    assert.equal(before.left, 200);
    assert.equal(before.top, 0);
    assert.equal(before.excerpt, "column-4");
    // The final read starts with a repeated header and includes bytes before the live first line.
    const earlier = wideLine(2) + "Earlier output: ".repeat(12);
    finish({
      ...last,
      status: "completed",
      exitCode: 0,
      aggregatedOutput: earlier + last.aggregatedOutput,
    });
    await row("returned").locator(".tool-meta").getByText(/Exit 0/).waitFor();
    const after = await reading();
    assert(after.left > before.left);
    assert.ok(Math.abs(after.column - before.column) <= 1);
    assert.equal(after.excerpt, before.excerpt);
    assert.equal(after.anchor, before.anchor + earlier.length);
    assert.equal(after.focus, before.focus + earlier.length);
    assert.ok(Math.abs(after.inset - before.inset) <= 1);
    assert(await returnedOutput.evaluate((pre) => document.activeElement === pre));

    snapshot = {
      id: "live",
      status: "inProgress",
      items: [
        { ...last, aggregatedOutput: "Another session\n" + last.aggregatedOutput },
      ],
    };
    await page.locator("#back").click();
    await page.locator(`.session-row[data-thread-id="${otherId}"]`).click();
    await returnedOutput.getByText("Another session", { exact: false }).waitFor();
    await atOutputEnd("returned");
    assert.equal(await returnedOutput.evaluate((pre) => pre.scrollLeft), 0);
    assert.equal(await page.evaluate(() => getSelection().toString()), "");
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
      await run(browser, false);
      await run(browser, true);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
