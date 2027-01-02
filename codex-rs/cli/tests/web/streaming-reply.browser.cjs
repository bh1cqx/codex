const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000001";
const turnId = "current";
const sections = Array.from({ length: 60 }, (_, i) =>
  `### Section ${i + 1}\n\nA finished paragraph.\nIts wrapped line.\n\n`);
const message = "Read this finished paragraph with a [guide](https://example.com/guide) " +
  "and a [file](src/guide.md) in a [checkout](/checkout).\n\n" +
  sections.join("") + "Current answer with **bold** and text";
const rich = '[data-item-id="reply"] .rich';
async function longFence(page, append) {
  const prefix = ('name = "reading"\n' + "pass\n".repeat(200) + "# ").padEnd(32 * 1024 - 1, "x");
  append("~~~~python\n" + prefix);
  const block = page.locator(rich + ' .code-block[data-language="python"]');
  const string = block.locator(".tool-token-string");
  await string.waitFor({ state: "attached" });
  await string.evaluate(node => {
    const pre = node.closest("pre");
    pre.scrollTop = 70;
    const text = node.firstChild;
    getSelection().setBaseAndExtent(text, 1, text, 8);
    window.longCode = { pre, text, top: pre.scrollTop };
  });
  append("🌲 raw tail\r");
  await page.waitForFunction(() => longCode.pre.textContent.endsWith("raw tail\r"));
  assert.deepEqual(await block.evaluate(node => [
    node.querySelector("pre") === longCode.pre, longCode.top > 0 && longCode.pre.scrollTop === longCode.top,
    getSelection().anchorNode === longCode.text, getSelection().toString(),
    document.createTreeWalker(longCode.pre, NodeFilter.SHOW_TEXT).lastChild().data === "🌲 raw tail\r",
  ]), [true, true, true, "reading", true]);
  const lines = "x".repeat(32763) + "\n\n" + "plain tail with\ttabs\n".repeat(1800);
  append("\n~~~\n" + lines + "Tail selection.\n  ~~");
  await page.waitForFunction(() => longCode.pre.textContent.endsWith("Tail selection.\n  ~~"));
  assert.equal(await page.evaluate(() => getSelection().toString()), "reading");
  await block.evaluate(node => {
    const tail = document.createTreeWalker(node.querySelector("code"), NodeFilter.SHOW_TEXT).lastChild();
    const start = tail.data.indexOf("Tail selection.");
    getSelection().setBaseAndExtent(tail, start, tail, start + 4);
  });
  append("~");
  await page.waitForFunction(() => longCode.pre.textContent.endsWith("  ~~~"));
  append("~\n");
  const expected = prefix + "🌲 raw tail\n~~~\n" + lines + "Tail selection.\n";
  await page.waitForFunction(expected => longCode.pre.textContent === expected, expected);
  assert.equal(await page.evaluate(() => getSelection().toString()), "Tail");
  assert.equal(await block.locator("pre").innerText(), expected);
  const geometry = await block.locator("pre").evaluate(pre => {
    const plain = pre.cloneNode(false);
    const code = document.createElement("code");
    code.textContent = pre.textContent;
    plain.append(code);
    pre.after(plain);
    const same = pre.scrollHeight === plain.scrollHeight && pre.scrollWidth === plain.scrollWidth;
    plain.remove();
    return same;
  });
  assert(geometry, "grouping the lines must retain blank lines and horizontal overflow");
  await block.locator(".copy-code").press("Enter");
  await block.getByRole("button", { name: "Code copied" }).waitFor();
  assert.equal(await page.evaluate(() => window.copiedCode), expected);

  const minified = 'const n = "sample"; '.repeat(1800).slice(0, 32760);
  append("~~~javascript\n" + minified);
  const single = page.locator(rich + ' .code-block[data-language="javascript"] pre');
  await single.locator(".tool-token-keyword").first().waitFor({ state: "attached" });
  await single.evaluate(pre => {
    const keyword = pre.querySelector(".tool-token-keyword").firstChild;
    const string = pre.querySelector(".tool-token-string").firstChild;
    const selection = getSelection();
    selection.setBaseAndExtent(string, 7, keyword, 1);
    pre.scrollLeft = 100;
    window.minifiedReading = { left: pre.scrollLeft, text: selection.toString() };
  });
  append(" final expression");
  await page.waitForFunction(() => document.querySelector('.code-block[data-language="javascript"] pre')
    ?.textContent.endsWith(" final expression"));
  assert.deepEqual(await single.evaluate(pre => {
    const selection = getSelection();
    return [!pre.querySelector(".tool-token-keyword"), minifiedReading.left > 0 &&
      pre.scrollLeft === minifiedReading.left, selection.toString() === minifiedReading.text &&
      selection.anchorNode === selection.focusNode && selection.anchorOffset > selection.focusOffset];
  }), [true, true, true]);
  append("\n~~~\n");
}

async function verify(browser, phone) {
  const recordedCode = "sample = 42\n".repeat(3200);
  const context = await browser.newContext({
    viewport: { width: phone ? 390 : 1280, height: 844 },
    isMobile: phone,
    hasTouch: phone,
  });
  try {
    let socket;
    await fixture([threadId], ({ peer, id, method }) => {
      if (method === "web/worktree/list") {
        peer.send(JSON.stringify({ id, result: { worktrees: [{ path: "/checkout", branch: "topic" }] } }));
        return true;
      }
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
                  items: [
                    { id: "prior-prompt", type: "userMessage", content: [{ type: "text", text: "Check the sample." }] },
                    { id: "recorded-code", type: "agentMessage", text: "~~~python\n" + recordedCode + "~~~" },
                    ...["one", "two"].map((id) => ({
                      type: "commandExecution",
                      id,
                      command: "echo sample",
                      status: "completed",
                      aggregatedOutput: "sample",
                    })),
                  ],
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
    let streamed = message;
    const append = (delta) => {
      streamed += delta;
      notify("item/agentMessage/delta", { delta });
    };
    await page.goto(`${origin}/?thread=${threadId}&view=session#token=test`);
    await page.locator(rich).getByText("bold", { exact: true }).waitFor();
    const savedCode = page.locator('[data-item-id="recorded-code"] code');
    assert.deepEqual(await savedCode.evaluate(node => [
      node.querySelectorAll('[class^="tool-token-"]').length, node.textContent.length,
    ]), [0, recordedCode.length]);
    const wrapped = page.locator(rich + " p").filter({hasText:"A finished paragraph."}).first();
    assert.deepEqual(await wrapped.evaluate(p => [...p.childNodes].map(n => n.textContent)),
      ["A finished paragraph.\nIts wrapped line."]);
    const directory = page.locator("#thread-location");
    if (phone) await page.locator("#session-details-toggle").tap();
    await directory.waitFor();
    await directory.evaluate((field) => getSelection().selectAllChildren(field));
    assert.equal(await page.evaluate(() => getSelection().toString()), "/project");
    await page.evaluate(() => {
      window.prefixChecks = [];
      const starts = String.prototype.startsWith;
      const includes = String.prototype.includes;
      String.prototype.startsWith = function (prefix, ...args) {
        if (typeof prefix === "string" && starts.call(prefix, "Read this finished paragraph")) {
          window.prefixChecks.push(prefix.length);
        }
        return starts.call(this, prefix, ...args);
      };
      String.prototype.includes = function (needle, from) {
        if (starts.call(this, "Read this finished paragraph") &&
            (needle === ":codex-file-citation{" || needle === ":codex-followup[")) {
          window.prefixChecks.push(Math.max(0, this.length - (from || 0)));
        }
        return includes.call(this, needle, from);
      };
      window.newHeadings = window.newCodeBlocks = window.streamedCells = 0;
      const create = document.createElement.bind(document);
      document.createElement = (tag, ...args) => {
        if (tag === "h5") window.newHeadings++;
        if (tag === "pre") window.newCodeBlocks++;
        if (tag === "td") window.streamedCells++;
        return create(tag, ...args);
      };
    });
    append(" with more text");
    await page.locator(rich).getByText(/with more text/).waitFor();
    assert.equal(await page.evaluate(() => window.newHeadings), 0);
    assert.equal(await page.evaluate(() => getSelection().toString()), "/project");
    assert(await page.evaluate(old => window.prefixChecks.length > 0 && window.prefixChecks.every(n => n < old), message.length),
      "A verified append should search only the new text and a possible split directive");
    notify("thread/settings/updated", { threadSettings: { cwd: "/second/project" } });
    await directory.getByText("/second/project", { exact: true }).waitFor();
    assert.equal(await directory.getAttribute("title"), "/second/project");
    append(" here");
    await page.locator(rich).getByText(/with more text here/).waitFor();
    const file = page.locator(rich).getByRole("link", { name: "file", exact: true });
    assert.equal(await file.getAttribute("data-local-path"), "/second/project/src/guide.md");
    const worktree = page.locator(rich).getByRole("link", { name: "View worktree diff" });
    await worktree.waitFor();
    notify("thread/settings/updated", { threadSettings: { cwd: "/project" } });
    await directory.getByText("/project", { exact: true }).waitFor();
    await worktree.waitFor({ state: "detached" });
    notify("thread/settings/updated", { threadSettings: { cwd: "/second/project" } });
    await directory.getByText("/second/project", { exact: true }).waitFor();
    await page.evaluate(() => {
      window.hintWrites = 0;
      window.composerHints = new MutationObserver(records => { window.hintWrites += records.length; });
      window.composerHints.observe(document.getElementById("message"), {
        attributes: true, attributeFilter: ["placeholder", "aria-label"],
      });
      for (const id of ["conversation-title", "conversation-color", "pop-out-session", "diff-popout"]) {
        window.composerHints.observe(document.getElementById(id), {
          attributes: true, attributeFilter: ["title", "hidden"],
        });
      }
    });
    append(" once");
    await page.locator(rich).getByText(/text here once/).waitFor();
    assert.equal(await page.evaluate(() => {
      window.composerHints.disconnect();
      return window.hintWrites;
    }), 0);
    await worktree.waitFor();
    const group = page.locator("#messages .activity-group");
    if (!(await group.evaluate((node) => node.open))) await group.locator(":scope > summary").click();
    const command = group.locator('[data-item-id="one"]');
    await command.locator(":scope > summary").click();
    const output = command.locator(".command-output");
    await output.evaluate((pre) => getSelection().setBaseAndExtent(pre.firstChild, 1, pre.firstChild, 5));
    await page.locator('[data-item-id="prior-prompt"]').evaluate((row) => {
      window.priorPromptReads = 0;
      const query = row.querySelector.bind(row);
      row.querySelector = (selector) => {
        window.priorPromptReads++;
        return query(selector);
      };
    });
    append(" more");
    append(" samples");
    await page.locator(rich).getByText(/more samples/).waitFor();
    assert.equal(await page.evaluate(() => window.priorPromptReads), 0);
    assert.equal(await page.evaluate(() => getSelection().toString()), "ampl");
    assert(await command.evaluate((node) => node.open));
    notify("item/completed", {
      turnId: "older",
      item: { id: "one", type: "commandExecution", command: "echo sample", status: "completed", aggregatedOutput: "prefix sample" },
    });
    await output.getByText("prefix sample", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => getSelection().toString()), "ampl");
    const reading = page.locator(rich).getByRole("heading", { name: "Section 30", exact: true });
    await reading.evaluate(async (node) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      node.scrollIntoView({ block: "center" });
    });
    await page.getByRole("button", { name: "Latest", exact: true }).waitFor();
    const readingY = () => reading.evaluate((node) => node.getBoundingClientRect().top);
    const before = await readingY();
    await page.locator(rich).evaluate((body) => {
      window.newHeadings = 0;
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
      .getByText(/more samples grows/)
      .waitFor();
    assert.equal(await page.evaluate(() => window.newHeadings), 0);
    assert(Math.abs((await readingY()) - before) <= 1);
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
    const prefix = "echo recorded output\n".repeat(70);
    append("\n\n```sh\n" + prefix + "echo current");
    await page
      .locator(rich)
      .locator("pre")
      .getByText(/current/)
      .waitFor();
    const block = page.locator(rich + " .code-block");
    const copy = block.locator(".copy-code");
    await copy.evaluate(button => button.focus({ preventScroll: true }));
    await block.evaluate(box => {
      const pre = box.querySelector("pre");
      pre.scrollTop = 70;
      const token = pre.querySelector(".tool-token-command").firstChild;
      const selection = getSelection();
      selection.setBaseAndExtent(token, 0, token, token.length);
      window.readingCode = { pre, token, top: pre.scrollTop };
      window.newCodeBlocks = 0;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true, value: { writeText: async text => { window.copiedCode = text; } },
      });
    });
    append(" value\r\n\r\nmore");
    await page.locator(rich).locator("pre").getByText(/more/).waitFor();
    assert.deepEqual(await block.evaluate(box => [
      box.querySelector("pre") === readingCode.pre,
      readingCode.top > 0 && readingCode.pre.scrollTop === readingCode.top,
      getSelection().anchorNode === readingCode.token && getSelection().toString(),
      document.activeElement === box.querySelector(".copy-code"), window.newCodeBlocks,
    ]), [true, true, "echo", true, 0]);
    await copy.press("Enter");
    await block.getByRole("button", { name: "Code copied" }).waitFor();
    assert.equal(await page.evaluate(() => window.copiedCode), prefix + "echo current value\n\nmore");
    append(" lines\r\n```");
    await page.waitForFunction(
      prefix =>
        document.querySelector('[data-item-id="reply"] pre')?.textContent ===
        prefix + "echo current value\n\nmore lines\n",
      prefix,
    );
    assert.equal(await copy.getAttribute("aria-label"), "Copy code");
    append(" still inside");
    await page.locator(rich).locator("pre").getByText(/still inside/).waitFor();
    append("\r\n```\r\n");
    await page.waitForFunction(
      prefix =>
        document.querySelector('[data-item-id="reply"] pre')?.textContent ===
        prefix + "echo current value\n\nmore lines\n``` still inside\n",
      prefix,
    );
    append('~~~json\n{"reading"');
    const json = page.locator(rich + ' .code-block[data-language="json"]');
    await json.locator(".tool-token-string").filter({ hasText: '"reading"' }).waitFor();
    append(': true}\n~~~\n~~~diff\n+First line');
    await json.locator(".tool-token-key").filter({ hasText: '"reading"' }).waitFor();
    const diff = page.locator(rich + " pre.diff");
    await diff.getByText("+First line", { exact: true }).waitFor();
    await diff.evaluate(pre => { window.diffText = pre.firstChild.firstChild; });
    append("\n+Second line\n~~~\n");
    await diff.getByText(/Second line/).waitFor();
    assert(await diff.evaluate(pre => pre.firstChild.firstChild === window.diffText));
    await longFence(page, append);
    await page.evaluate(() => { window.newCodeBlocks = 0; });
    append("Column A | Column B\r\n---");
    await page.locator(rich).getByText("Column A | Column B", { exact: true }).waitFor();
    append(" | ---\r\nOne | Two");
    await page.locator(rich).getByRole("cell", { name: "Two" }).waitFor();
    assert.equal(await page.evaluate(() => window.newCodeBlocks), 0);
    append("\r\n[Guide](https://example.org/guide) | Selected cell\r\n");
    const table = page.locator(rich).getByRole("table");
    await table.getByRole("cell", { name: "Selected cell" }).waitFor();
    const guide = table.getByRole("link", { name: "Guide" });
    await guide.focus();
    await table.getByText("Selected cell").evaluate(cell => {
      const range = document.createRange();
      range.selectNodeContents(cell.firstChild);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      window.streamedCells = 0;
    });
    append("Three | **Four**\r\n");
    await table.getByRole("cell", { name: "Four" }).waitFor();
    assert.equal(await page.evaluate(() => window.streamedCells), 2);
    append("Five");
    await page.locator(rich + " > p").getByText("Five", { exact: true }).waitFor();
    append(" | Six");
    await table.getByRole("cell", { name: "Six" }).waitFor();
    assert.equal(await page.locator(rich + " > p").getByText("Five", { exact: true }).count(), 0);
    append(" more\r");
    append("\nAfter the table\n\n");
    await table.getByRole("cell", { name: "Six more" }).waitFor();
    await page.locator(rich + " > p").getByText("After the table", { exact: true }).waitFor();
    assert.equal(await table.getByRole("row").count(), 5);
    assert.equal(await page.evaluate(() => getSelection().toString()), "Selected cell");
    assert(await guide.evaluate(link => link === document.activeElement));
    const citation = ':codex-file-citation{path="report.md"}';
    append("\n\n[" + citation + "]\n\nBounded tail.\n\n");
    const cited = page.locator(rich).getByRole("link", { name: "report.md", exact: true });
    await cited.waitFor();
    await page.evaluate(() => { window.newHeadings = window.newCodeBlocks = 0; });
    append("Plain text after the reference.\n\n");
    await page.locator(rich).getByText("Plain text after the reference.", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => [window.newHeadings, window.newCodeBlocks]), [0, 0]);
    append("[authored](#file-citation-0)\n\n");
    await page.locator(rich).getByText("authored", { exact: true }).waitFor();
    assert.equal(await cited.count(), 1, "an authored marker must not become a second citation");
    append("[" + citation + "]: https://example.org/field\n\n");
    await cited.waitFor({ state: "detached" });
    append(':codex-followup[Inspect]{prompt="part');
    await page.locator(rich + "[data-pending-followup]").waitFor();
    append(' two"}\n\n');
    await page.locator(rich + ':not([data-pending-followup])').getByRole("button", { name: "Inspect" }).waitFor();
    assert.equal(await page.evaluate(() => getSelection().toString()), "Selected cell");
    assert(await guide.evaluate(link => link === document.activeElement));
    append("\n\n[Survey guide](https://example.org/field) **Selected station**\n" +
      Array.from({ length: 620 }, (_, i) => `Channel ${i}: ${"depth ".repeat(12)}`).join("\n"));
    const completedGuide = page.locator(rich).getByRole("link", { name: "Survey guide" });
    await completedGuide.focus();
    await page.locator(rich + " strong").filter({ hasText: "Selected station" }).evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el.firstChild);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    append("\n\n:codex-file-citat");
    await page.locator(rich).getByText(":codex-file-citat", { exact: true }).waitFor({state:"attached"});
    append('ion{path="/second/project/part.rs" purpose="output"}\n');
    await page.locator(rich).getByRole("link", { name: "part.rs" }).waitFor({state:"attached"});
    notify("item/completed", { item: { id: "reply", type: "agentMessage", text: streamed + " *Finalized.*" } });
    await page.locator(rich + " em").getByText("Finalized.", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => getSelection().toString()), "Selected station");
    assert(await completedGuide.evaluate(link => link === document.activeElement));
    notify("item/completed", {
      item: { id: "reply", type: "agentMessage", text: "Final replacement." },
    });
    await page
      .locator(rich)
      .getByText("Final replacement.", { exact: true })
      .waitFor();
    assert.equal(await page.locator(rich).getByRole("link").count(), 0);
    notify("turn/completed", { turn: { id: turnId, status: "completed" } });
    await page.locator('[data-item-id="reply"].turn-final-answer').waitFor();
    await page.locator(`.turn-recap[data-turn-id="${turnId}"]`).waitFor();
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
      for (const phone of [false, true]) await verify(browser, phone);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
