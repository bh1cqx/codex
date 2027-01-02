const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000009";
const otherThread = "00000000-0000-4000-8000-000000000010";
const folder = "/project/notes";
const path = `${folder}/guide.md`;
const literalName = "two\tlines.txt";
const literalPath = `${folder}/${literalName}`;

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

async function verifyReconnect(browser) {
  const ctx = await browser.newContext();
  try {
    let peer, owner = "a".repeat(64), holdOwner, busy = false, downloads = 0;
    let initialize = Promise.withResolvers();
    const oldRead = Promise.withResolvers(),
      releaseOldRead = Promise.withResolvers();
    let holdFirstRead = false, oldRequest;
    const reads = [];
    await fixture([], (rpc) => {
      peer = rpc.peer;
      const reply = (result) => rpc.peer.send(JSON.stringify({ id: rpc.id, result }));
      if (rpc.method === "initialize" && initialize) {
        initialize.resolve(() => reply({}));
      } else if (rpc.method === "web/catalogViews/owner") {
        const identity = { owner, accountPrincipal: owner !== null };
        if (holdOwner) {
          holdOwner.resolve(() => reply(identity));
          holdOwner = null;
        } else reply(identity);
      } else if (rpc.method === "web/filePreview/watch" || rpc.method === "web/filePreview/unwatch")
        reply({});
      else return false;
      return true;
    })(ctx);
    const revision = "first-revision";
    await ctx.route(origin + "/local-file/download", (route) => {
      downloads++;
      return route.fulfill({ status: 503, json: { error: "Download failed before connecting." } });
    });
    await ctx.route(origin + "/local-file/preview", async (route) => {
      const known = route.request().headers()["x-codex-preview-revision"];
      reads.push(known);
      if (holdFirstRead) {
        holdFirstRead = false;
        oldRequest = route.request();
        oldRead.resolve();
        await releaseOldRead.promise;
        return route.fulfill({ headers: { "X-Codex-Preview-Revision": "old" },
          json: { kind: "text", name: "note.txt", path: "/note.txt", text: "Unverified late result.", size: 23 } });
      }
      if (busy) return route.fulfill({ status: 429, json: { error: "File host is busy." } });
      const headers = { "X-Codex-Preview-Revision": revision };
      return route.fulfill(known === revision ? { status: 204, headers } : {
        headers, json: { kind: "text", name: "note.txt", path: "/note.txt", text: "Original words", size: 14 },
      });
    });
    const page = await ctx.newPage();
    const url = new URL(origin);
    url.searchParams.set("view", "file");
    url.searchParams.set("file", "/note.txt");
    url.hash = "token=test";
    await page.goto(url.href);
    const dialog = page.locator("#file-preview"), body = dialog.locator("#file-preview-content");
    await body.getByText("Original words").waitFor();
    await dialog.getByRole("button", { name: "Download file" }).click();
    await dialog.getByText("Download failed before connecting.").waitFor();
    const start = await within(initialize.promise, "Initialize was not received");
    busy = true;
    initialize = null;
    start();
    const retry = dialog.getByRole("button", { name: "Retry" });
    await retry.waitFor();
    assert.equal(await body.textContent(), "");
    assert(reads.every((known) => known === ""));
    busy = false;
    await retry.click();
    await body.getByText("Original words").waitFor();
    await retry.waitFor({ state: "hidden" });
    const original = await body.locator("code").elementHandle();
    await dialog.getByRole("button", { name: "Find in file" }).click();
    const query = dialog.getByRole("textbox", { name: "Find in file" });
    await query.fill("words");
    for (const next of [owner, "b".repeat(64), null]) {
      const shared = next !== null && next === owner;
      const paused = Promise.withResolvers();
      holdOwner = paused;
      const before = reads.length;
      busy = true;
      if (shared) initialize = Promise.withResolvers();
      await peer.close({ code: 1001, reason: "Reconnecting for test" });
      owner = next;
      if (shared) {
        const restoreSocket = await within(initialize.promise, "Reconnect did not start");
        assert(await body.isVisible(), "A verified source disappeared while reconnecting");
        await dialog.getByText("Offline. Showing the last preview.").waitFor();
        assert(await original.evaluate((n) => n.isConnected));
        assert(await dialog.getByRole("button", { name: "Go to line" }).isVisible());
        await query.fill("Original");
        await dialog.locator("#file-preview-find-count").getByText("1 of 1").waitFor();
        await query.fill("words");
        await dialog.getByRole("button", { name: "Download file" }).click();
        await dialog.getByText("Reconnect to download this file.").waitFor();
        assert.equal(downloads, 1);
        assert(await dialog.getByRole("button", { name: "Retry" }).isHidden());
        assert.equal(reads.length, before);
        initialize = null;
        restoreSocket();
      }
      await dialog.getByText("Reconnecting to verify file access…").waitFor();
      const respond = await within(paused.promise, "File owner was not checked on reconnect");
      assert(await body.isHidden());
      assert(await query.isHidden());
      assert.equal(reads.length, before);
      const checked = page.waitForResponse((r) => r.status() === 429);
      respond();
      await checked;
      const retry = dialog.getByRole("button", { name: "Retry" });
      await retry.waitFor();
      assert(reads.slice(before).every((known) => known === (shared ? revision : "")));
      if (shared) {
        assert(await original.evaluate((n) => n.isConnected));
        assert.equal(await query.inputValue(), "words");
        assert(await dialog.getByText("Could not refresh. Showing the last preview.").isVisible());
      } else {
        assert.equal(await body.textContent(), "");
        assert(await dialog.locator("#file-preview-stale").isHidden());
      }
      busy = false;
      await retry.click();
      await body.getByText("Original words").waitFor();
      await retry.waitFor({ state: "hidden" });
    }
    initialize = Promise.withResolvers();
    const other = await ctx.newPage();
    holdFirstRead = true;
    await other.goto(url.href);
    await within(oldRead.promise, "First HTTP preview did not start");
    const cancelled = other.waitForEvent("requestfailed", { predicate: (req) => req === oldRequest });
    busy = true;
    (await within(initialize.promise, "Second initialize was not received"))();
    await cancelled;
    releaseOldRead.resolve();
    await other.locator("#file-preview-error").getByText("File host is busy.").waitFor();
    assert.equal(await other.locator("#file-preview-content").textContent(), "");
  } finally {
    await ctx.close();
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
      failure,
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
    await fixture([threadId, otherThread], (rpc) => {
      peer = rpc.peer;
      const reply = (response) =>
        rpc.peer.send(JSON.stringify({ id: rpc.id, ...response }));
      if (rpc.method === "thread/resume") {
        reply({
          result: {
            thread: {
              id: rpc.params.threadId,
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
      assert([path, folder, literalPath].includes(target));
      reads.push(target);
      const known = req.headers()["x-codex-preview-revision"];
      if (reads.length === 1) assert.equal(known, "");
      if (reads.length === 2) assert.equal(known, mobile ? "" : revision);
      if (target === literalPath) return route.fulfill({
        json: { path: target, name: literalName, kind: "text", text: "Literal filename.", size: 17 },
      });
      const readFailure = failure;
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
      if (readFailure === "offline") return route.abort();
      if (readFailure)
        return route.fulfill({ status: readFailure, json: { error: `Preview failed (HTTP ${readFailure}).` } });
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
      window.headingTitleReads = 0;
      const text = Object.getOwnPropertyDescriptor(Node.prototype, "textContent");
      Object.defineProperty(HTMLHeadingElement.prototype, "textContent", {
        ...text,
        get() {
          if (this.closest("#file-preview-content")) window.headingTitleReads++;
          return text.get.call(this);
        },
      });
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
    await page.keyboard.press("Control+g");
    const headings = dialog.locator("#file-preview-heading-select");
    assert(await dialog.getByLabel("Line or range", { exact: true }).isVisible());
    assert.equal(await headings.locator("option").count(), 0);
    assert.equal(await page.evaluate(() => window.headingTitleReads), 0);
    await hit(dialog.getByRole("button", { name: "Headings", exact: true }));
    await headings.selectOption("registered");
    assert.equal(await page.evaluate(() => window.headingTitleReads), 1);
    text = article("Ready");
    await change(fileWatch);
    await title("Ready").waitFor();
    assert.deepEqual(await headings.locator("option").allTextContents(), ["Choose a heading", "Ready"]);
    assert.equal(await headings.inputValue(), "");
    await dialog.getByText("Headings changed. Choose a heading again.").waitFor();
    await hit(dialog.getByRole("button", { name: "Cancel", exact: true }));

    await hit(dialog.getByRole("button", { name: "Source", exact: true }));
    const problem = dialog.locator("#file-preview-problem");
    const stale = problem.getByText("Could not refresh. Showing the last preview.");
    const retry = problem.getByRole("button", { name: "Retry" });
    const query = dialog.getByRole("textbox", { name: "Find in file" });
    const count = dialog.locator("#file-preview-find-count");
    const nextMatch = dialog.getByRole("button", { name: "Next match" });
    await page.keyboard.press("Control+f");
    await query.fill("Sample paragraph");
    const code = await body.locator("code").elementHandle();
    for (const outage of ["offline", 429]) {
      const top = await body.evaluate((node) => node.scrollTop);
      const matches = await count.textContent();
      failure = outage;
      await change(fileWatch);
      await problem.waitFor();
      assert(await code.evaluate((node) => node.isConnected), `Lost the open preview after ${outage}`);
      await stale.waitFor();
      assert.equal(await query.inputValue(), "Sample paragraph");
      assert.equal(await count.textContent(), matches);
      assert(await dialog.getByRole("button", { name: "Go to line", exact: true }).isVisible());
      assert.equal(await body.evaluate((node) => node.scrollTop), top);
      await hit(nextMatch);
      const next = await count.textContent();
      assert.notEqual(next, matches);
      const nextTop = await body.evaluate((node) => node.scrollTop);
      failure = undefined;
      const response = page.waitForResponse((r) => r.url().endsWith("/local-file/preview"));
      if (outage === "offline") await hit(retry);
      else await change(fileWatch);
      assert.equal((await response).status(), mobile ? 200 : 204);
      await problem.waitFor({ state: "hidden" });
      assert(await code.evaluate((node) => node.isConnected));
      assert.equal(await body.evaluate((node) => node.scrollTop), nextTop);
      assert.equal(await count.textContent(), next);
    }
    await query.press("Escape");
    const replaced = holdRead();
    failure = 503;
    await change(fileWatch);
    await replaced.started;
    failure = 429;
    const busyRead = holdRead();
    await change(fileWatch);
    replaced.release();
    await busyRead.started;
    await stale.waitFor();
    assert(await code.evaluate((node) => node.isConnected));
    failure = mobile ? 401 : 403;
    await change(fileWatch);
    busyRead.release();
    await problem.getByText(`Preview failed (HTTP ${failure}).`).waitFor();
    assert.equal(await body.textContent(), "");
    assert(await stale.isHidden());
    assert(await dialog.locator("#file-preview-find").isHidden());
    failure = undefined;
    await hit(retry);
    await body.locator("code").waitFor();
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
    await body.evaluate(pane => {
      const text = Object.getOwnPropertyDescriptor(Node.prototype, "textContent");
      pane.fullTextReads = 0;
      Object.defineProperty(pane, "textContent", {
        ...text,
        get() {
          pane.fullTextReads++;
          return text.get.call(this);
        },
      });
    });
    const fullTextReads = () => body.evaluate(pane => pane.fullTextReads);
    text = "An added paragraph.\n\n".repeat(12) + text;
    await change(fileWatch);
    await body.locator("code").filter({ hasText: "An added paragraph." }).waitFor();
    const afterEdit = await sourceOffset(false);
    assert(Math.abs(beforeEdit - afterEdit) < 2, `Source line moved from ${beforeEdit} to ${afterEdit}`);
    assert.equal(await fullTextReads(), 0);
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

    failure = 429;
    await change(fileWatch);
    await stale.waitFor();
    failure = undefined;
    const oldFile = holdRead();
    await change(fileWatch);
    await oldFile.started;
    await hit(dialog.getByRole("link", { name: "Parent directory" }));
    await body.getByText("This folder is empty.").waitFor();
    assert(await stale.isHidden());
    assert(unwatches.includes(fileWatch));
    oldFile.release();
    const folderWatch = watches.at(-1).watchId;
    assert.equal(watches.at(-1).path, folder);
    const beforeFolderEdit = await fullTextReads();
    entries = [{ name: "new-note.md", kind: "file" }];
    await change(folderWatch);
    await body.getByRole("link", { name: /new-note\.md/ }).waitFor();
    assert.equal(await fullTextReads(), beforeFolderEdit);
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

    unsupported = false;
    await hit(dialog.getByRole("button", { name: "Close", exact: true }));
    await dialog.waitFor({ state: "hidden" });
    const opened = reads.length;
    const ready = page.waitForResponse((r) => r.url().endsWith("/local-file/preview") && reads.length >= opened + 2);
    await hit(opener);
    await title("Static preview").waitFor();
    await ready;
    for (const switchScope of ["session", "account"]) {
      failure = 429;
      await change(watches.at(-1).watchId);
      await stale.waitFor();
      const nextRead = page.waitForRequest((r) => r.url().endsWith("/local-file/preview"));
      if (switchScope === "session") {
        await page.evaluate((id) => {
          const url = new URL(location.href);
          url.searchParams.set("thread", id);
          history.pushState({}, "", url);
          dispatchEvent(new PopStateEvent("popstate"));
        }, otherThread);
      } else peer.send(JSON.stringify({ method: "account/updated", params: {} }));
      assert.equal((await nextRead).headers()["x-codex-preview-revision"], "");
      await problem.getByText("Preview failed (HTTP 429).").waitFor();
      assert.equal(await body.textContent(), "");
      assert(await stale.isHidden());
      failure = undefined;
      text = article(switchScope);
      await hit(retry);
      await title(switchScope).waitFor();
    }
    entries = [{ name: literalName, kind: "file" }];
    await hit(dialog.getByRole("link", { name: "Parent directory" }));
    await hit(body.getByRole("link", { name: /two\s+lines\.txt/ }));
    await body.getByText("Literal filename.").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("file"), literalPath);
    await page.evaluate(() => dispatchEvent(new PopStateEvent("popstate")));
    assert(await body.getByText("Literal filename.").isVisible());
    const direct = new URL(page.url());
    direct.searchParams.set("file", path);
    await page.goto(direct.href);
    await title("account").waitFor();
    const started = Promise.withResolvers(), finish = Promise.withResolvers();
    await ctx.route(origin + "/local-file/download", async (route) => {
      started.resolve();
      await finish.promise;
      await route.fulfill({ status: 503, json: { error: "Could not download the sample." } });
    });
    await hit(dialog.getByRole("button", { name: "Download file" }));
    await started.promise;
    await hit(dialog.getByRole("button", { name: "Close", exact: true }));
    await dialog.waitFor({ state: "hidden" });
    finish.resolve();
    await page.locator("#notice").getByText("Could not download the sample.").waitFor();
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
      await verifyReconnect(browser);
    } finally {
      await browser.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { verify };
