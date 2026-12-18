const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000009";
const folder = "/project/notes";
const path = `${folder}/guide.md`;

function article(revision, prefix = "") {
  const lines = Array.from({ length: 360 }, (_, i) =>
    i % 2 ? `Sample paragraph ${i + 1}.` : "",
  );
  lines[0] = `# ${revision}${prefix}`;
  lines[1] = "";
  lines[239] = `Line 240, ${revision}.`;
  return lines.join("\n");
}

async function within(promise, message) {
  const deadline = Promise.withResolvers();
  const timer = setTimeout(() => deadline.reject(new Error(message)), 7000);
  try {
    return await Promise.race([promise, deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function verify(browser, width) {
  const mobile = width === 320;
  const ctx = await browser.newContext({
    viewport: { width, height: 780 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const watches = [],
      unwatches = [],
      reads = [],
      errors = [];
    const firstWatch = Promise.withResolvers();
    let peer,
      pendingRead,
      unsupported = false,
      revision;
    let text = article("Original"),
      encoding = "utf-16le",
      entries = [];
    const turn = {
      id: "turn",
      status: "completed",
      items: [
        {
          id: "link",
          type: "agentMessage",
          phase: "final_answer",
          text: "Read the [sample guide](notes/guide.md).",
        },
      ],
    };
    await fixture([threadId], (rpc) => {
      peer = rpc.peer;
      const reply = (response) =>
        rpc.peer.send(JSON.stringify({ id: rpc.id, ...response }));
      if (rpc.method === "thread/resume") {
        reply({
          result: {
            thread: {
              id: threadId,
              cwd: "/project",
              name: "Sample",
              status: { type: "idle" },
              canAcceptDirectInput: true,
            },
            initialTurnsPage: { data: [turn], nextCursor: null },
          },
        });
      } else if (rpc.method === "web/filePreview/watch") {
        assert.deepEqual(Object.keys(rpc.params).sort(), ["path", "watchId"]);
        watches.push(rpc.params);
        if (watches.length === 1)
          firstWatch.resolve(() => reply({ result: {} }));
        else if (unsupported)
          reply({ error: { code: -32601, message: "Method not found" } });
        else reply({ result: {} });
      } else if (rpc.method === "web/filePreview/unwatch") {
        unwatches.push(rpc.params.watchId);
        reply({ result: {} });
      } else return false;
      return true;
    })(ctx);
    await ctx.route(`${origin}/local-file/preview`, async (route) => {
      const req = route.request();
      assert.equal(req.method(), "POST");
      assert.equal(req.headers().authorization, "Bearer test");
      assert(!Object.hasOwn(req.postDataJSON(), "encoding"));
      const target = req.postDataJSON().path;
      assert([path, folder].includes(target));
      reads.push(target);
      const known = req.headers()["x-codex-preview-revision"];
      if (reads.length === 1) assert.equal(known, "");
      if (reads.length === 2) assert.equal(known, mobile ? "" : revision);
      let response =
        target === folder
          ? {
              json: {
                path: folder,
                name: "notes",
                kind: "directory",
                entries: [...entries],
                truncated: false,
              },
            }
          : text === null
            ? { status: 404, json: { error: "Sample file is unavailable." } }
            : {
                json: {
                  path,
                  name: "guide.md",
                  kind: "text",
                  text,
                  encoding,
                  size: Buffer.byteLength(text, "utf16le") + 2,
                  truncated: false,
                },
              };
      if (!mobile && !response.status) {
        revision = createHash("sha256").update(JSON.stringify(response.json)).digest("base64url");
        const headers = { "X-Codex-Preview-Revision": revision };
        response = known === revision ? { status: 204, headers } : { ...response, headers };
      }
      if (pendingRead) {
        const held = pendingRead;
        pendingRead = null;
        held.started.resolve();
        await held.release.promise;
      }
      await route.fulfill(response);
    });
    function holdRead() {
      const started = Promise.withResolvers(),
        release = Promise.withResolvers();
      pendingRead = { started, release };
      return {
        started: within(started.promise, "Preview read did not start"),
        release: release.resolve,
      };
    }
    await ctx.addInitScript(() => {
      window.previewEvents = 0;
      window.WebSocket = class extends WebSocket {
        constructor(...args) {
          super(...args);
          this.addEventListener("message", (e) => {
            if (JSON.parse(e.data).method === "web/filePreview/changed")
              window.previewEvents++;
          });
        }
      };
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(7000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${origin}/?thread=${threadId}#token=test`);
    const hit = (el) => (mobile ? el.tap() : el.click());
    const opener = page.getByRole("link", {
      name: "sample guide",
      exact: true,
    });
    const dialog = page.locator("#file-preview"),
      body = dialog.locator("#file-preview-content");
    const title = (name) => body.getByRole("heading", { name, exact: true });
    let sent = 0;
    async function change(watchId, count = 1) {
      for (let i = 0; i < count; i++)
        peer.send(
          JSON.stringify({
            method: "web/filePreview/changed",
            params: { watchId },
          }),
        );
      sent += count;
      await page.waitForFunction((n) => window.previewEvents >= n, sent);
    }
    await opener.focus();
    await hit(opener);
    await title("Original").waitFor();
    const paragraph = body.getByText("Sample paragraph 42.", { exact: true });
    const paragraphOffset = () =>
      paragraph.evaluate(
        (el) =>
          el.getBoundingClientRect().top -
          document
            .querySelector("#file-preview-content")
            .getBoundingClientRect().top,
      );
    await paragraph.evaluate((el) => el.scrollIntoView({ block: "start" }));
    const offset = await paragraphOffset();
    text = article("Registered", "\nA new introduction.\n\nMore context.\n");
    const register = await within(
      firstWatch.promise,
      "The open file has no watch",
    );
    const fileWatch = watches[0].watchId;
    assert.equal(watches[0].path, path);
    register();
    await title("Registered").waitFor();
    if (!mobile) {
      const rechecked = page.waitForResponse(
        (r) => r.url() === `${origin}/local-file/preview` && r.status() === 204,
      );
      await change(fileWatch);
      await rechecked;
    }
    const metadata = dialog.locator("#file-preview-meta");
    assert.match(await metadata.innerText(), /UTF-16LE/);
    encoding = "utf-16be";
    await change(fileWatch);
    await metadata.filter({ hasText: "UTF-16BE" }).waitFor();
    assert(
      Math.abs((await paragraphOffset()) - offset) < 2,
      "reader stays on the same paragraph after a preceding insertion",
    );
    text = article("Ready");
    await change(fileWatch);
    await title("Ready").waitFor();

    await hit(dialog.getByRole("button", { name: "Source", exact: true }));
    if (!mobile) {
      const copy = dialog.getByRole("button", { name: "Copy preview link", exact: true });
      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true, value: { writeText: async (value) => { window.copiedLink = value; } },
        });
      });
      const selectFirst = () => body.locator("code").evaluate((code) => {
        const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
        const first = walker.nextNode();
        getSelection().setBaseAndExtent(first, 0, first, 1);
        window.copiedLink = undefined;
      });
      await selectFirst();
      const box = await copy.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      text += "\nAppended during copy.";
      await change(fileWatch);
      await body.locator("code").filter({ hasText: "Appended during copy." }).waitFor();
      await page.mouse.up();
      await dialog.getByRole("alert").filter({ hasText: "Select the lines again." }).waitFor();
      assert.equal(await page.evaluate(() => window.copiedLink), undefined);
      await page.evaluate(() => getSelection().removeAllRanges());
      await copy.click();
      await page.waitForFunction(() => window.copiedLink);
      assert.equal(new URL(await page.evaluate(() => window.copiedLink)).searchParams.get("sourceLines"), null);
      assert(await dialog.locator("#file-preview-problem").isHidden());
      await selectFirst();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x, box.y + box.height + 10);
      await page.mouse.up();
      await page.evaluate(() => getSelection().removeAllRanges());
      assert.equal(await page.evaluate(() => window.copiedLink), undefined);
      await copy.press("Enter");
      await page.waitForFunction(() => window.copiedLink);
      assert.equal(new URL(await page.evaluate(() => window.copiedLink)).searchParams.get("sourceLines"), null);
    }
    const sourceOffset = (placeNearTop) => body.evaluate((pane, place) => {
      const walker = document.createTreeWalker(pane, NodeFilter.SHOW_TEXT);
      const text = "Sample paragraph 42.";
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const offset = node.data.indexOf(text);
        if (offset < 0) continue;
        const range = new Range();
        range.setStart(node, offset);
        range.setEnd(node, offset + text.length);
        const top = () => range.getBoundingClientRect().top - pane.getBoundingClientRect().top;
        // Put the preceding blank line near the top of the viewport.
        if (place) pane.scrollTop += top() - 37;
        return top();
      }
      throw new Error("Missing source passage");
    }, placeNearTop);
    const beforeEdit = await sourceOffset(true);
    text = "An added paragraph.\n\n".repeat(12) + text;
    await change(fileWatch);
    await body.locator("code").filter({ hasText: "An added paragraph." }).waitFor();
    const afterEdit = await sourceOffset(false);
    assert(Math.abs(beforeEdit - afterEdit) < 2, `Source line moved from ${beforeEdit} to ${afterEdit}`);
    text = article("Ready");
    await change(fileWatch);
    await body.locator("code").filter({ hasText: "An added paragraph." }).waitFor({ state: "hidden" });
    await hit(dialog.getByRole("button", { name: "Preview", exact: true }));

    const goTo = dialog.getByRole("button", {
      name: "Go to line",
      exact: true,
    });
    const input = dialog.getByLabel("Line or range", { exact: true });
    await page.keyboard.press("Control+g");
    await input.fill("240–242");
    await input.dispatchEvent("keydown", {
      key: "g",
      ctrlKey: true,
      keyCode: 229,
    });
    assert.equal(await input.inputValue(), "240–242");
    await input.press("Enter");
    const mark = body.locator("[data-line-target]");
    const rangeLabel = dialog.locator(".preview-line-label");
    await mark.filter({ hasText: "Line 240, Ready." }).waitFor();
    assert.equal(await rangeLabel.innerText(), "Lines 240–242");
    const scrollTop = () => body.evaluate((e) => e.scrollTop);
    const initialTop = await scrollTop();
    await body.evaluate((e) => e.scrollTo(0, 550));
    const readingTop = await scrollTop();
    assert(Math.abs(initialTop - readingTop) > 400);
    const assertPosition = async () =>
      assert(
        Math.abs((await scrollTop()) - readingTop) < 2,
        "reading position changed",
      );
    await hit(goTo);
    await input.fill("275");
    const held = holdRead(),
      before = reads.length;
    text = article("First save");
    await change(fileWatch);
    await held.started;
    assert(await mark.filter({ hasText: "Line 240, Ready." }).isVisible());
    text = article("Latest save");
    await change(fileWatch, 12);
    assert.equal(reads.length - before, 1, "one read in flight");
    held.release();
    await mark.filter({ hasText: "Line 240, Latest save." }).waitFor();
    assert.equal(
      reads.length - before,
      2,
      "one trailing read picks up the last save",
    );
    assert.equal(await input.inputValue(), "275");
    assert(await input.evaluate((el) => el === document.activeElement));
    await assertPosition();
    await input.press("Escape");

    const quote = "Sample paragraph 36.";
    await body.evaluate((el, quote) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const text = walker.currentNode;
        const at = text.data.indexOf(quote);
        if (at >= 0) {
          getSelection().setBaseAndExtent(text, at + quote.length, text, at);
          return;
        }
      }
      throw Error("Missing sample paragraph");
    }, quote);
    const selection = () =>
      page.evaluate(() => {
        const selected = getSelection(),
          range = selected.getRangeAt(0);
        return {
          text: selected.toString(),
          backward:
            selected.focusNode === range.startContainer &&
            selected.focusOffset === range.startOffset,
          top: range.getBoundingClientRect().top,
        };
      });
    const oldSelection = await selection();
    text = article("New introduction", "\n\nAdded before the selection.\n");
    await change(fileWatch);
    await body
      .locator("code")
      .filter({ hasText: "Added before the selection." })
      .waitFor();
    const newSelection = await selection();
    assert.equal(newSelection.text, quote);
    assert(newSelection.backward);
    assert(Math.abs(newSelection.top - oldSelection.top) < 2);
    await page.evaluate(() => getSelection().removeAllRanges());
    text = article("After introduction");
    await change(fileWatch);
    await mark.filter({ hasText: "Line 240, After introduction." }).waitFor();
    await assertPosition();

    text = null;
    await change(fileWatch);
    await dialog
      .getByRole("alert")
      .getByText("Sample file is unavailable.")
      .waitFor();
    assert.equal(await mark.count(), 0);
    assert(await rangeLabel.isHidden());
    text = article("Restored");
    await change(fileWatch);
    await mark.filter({ hasText: "Line 240, Restored." }).waitFor();
    assert.equal(
      await dialog.locator("#file-preview-source").getAttribute("aria-pressed"),
      "true",
    );
    await assertPosition();
    assert.deepEqual(
      watches.map((w) => w.path),
      [path],
    );

    text = text.split("\n").slice(0, 240).join("\n");
    await change(fileWatch);
    await rangeLabel.filter({ hasText: /^Line 240$/ }).waitFor();
    await hit(dialog.locator("#file-preview-rendered"));
    await title("Restored").waitFor();
    text = article("Rendered again");
    await change(fileWatch);
    await title("Rendered again").waitFor();

    const oldFile = holdRead();
    await change(fileWatch);
    await oldFile.started;
    await hit(dialog.getByRole("link", { name: "Parent directory" }));
    await body.getByText("This folder is empty.").waitFor();
    assert(unwatches.includes(fileWatch));
    oldFile.release();
    const folderWatch = watches.at(-1).watchId;
    assert.equal(watches.at(-1).path, folder);
    entries = [{ name: "new-note.md", kind: "file" }];
    await change(folderWatch);
    await body.getByRole("link", { name: /new-note\.md/ }).waitFor();
    const oldFolder = holdRead();
    await change(folderWatch);
    await oldFolder.started;
    await hit(dialog.getByRole("button", { name: "Close", exact: true }));
    await dialog.waitFor({ state: "hidden" });
    oldFolder.release();
    const afterClose = reads.length;
    await change(folderWatch);
    assert.equal(reads.length, afterClose);
    assert(unwatches.includes(folderWatch));
    assert(!(await dialog.isVisible()));
    assert.equal(await body.textContent(), "");
    assert(await opener.evaluate((el) => el === document.activeElement));

    unsupported = true;
    text = article("Static preview");
    await hit(opener);
    await title("Static preview").waitFor();
    assert(!(await dialog.locator("#file-preview-problem").isVisible()));
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
}

if (require.main === module)
  (async () => {
    const browser = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      for (const width of [1360, 320]) await verify(browser, width);
    } finally {
      await browser.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { verify };
