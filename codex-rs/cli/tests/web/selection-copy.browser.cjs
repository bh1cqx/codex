const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { mockPreferences, save } = require("./preferences.browser.cjs");

const id = "00000000-0000-4000-8000-000000000001";
const path = "docs/notes.md";
const patch = "@@ -1 +1 @@\n-old line\n+new line\n";
const external = "https://example.org/guide?q=one#section";
const local = `${path}#L2`;
const paragraph = `Begin **Moss green** meets *silver* \`count\` [Guide](${external}) and [Notes](${local}).`;
const rawReply =
  "Result heading\n\nBegin Moss green meets silver count Guide and Notes.\n\nCross row end.";
const markdownReply = `## Result heading\n\n${paragraph}\n\nCross **row end**.`;
const turn = {
  id: "turn",
  status: "completed",
  items: [
    {
      id: "prompt",
      type: "userMessage",
      content: [{ type: "text", text: "Plain **prompt**." }],
    },
    {
      id: "answer",
      type: "agentMessage",
      text: `## Result heading\n\n${paragraph}\n\nCross **row end**.`,
    },
    { id: "next", type: "agentMessage", text: "Next *row begins*." },
    {
      id: "command",
      type: "commandExecution",
      command: "node sample.js",
      aggregatedOutput: "line 1\n``` embedded\nline 3",
      status: "completed",
      exitCode: 0,
    },
    {
      id: "change",
      type: "fileChange",
      changes: [{ path, kind: { type: "update" }, diff: patch }],
    },
  ],
};
function sample(history = turn) {
  const store = mockPreferences();
  const sockets = new Set();
  return {
    setup: fixture([id], ({ peer, id: request, method, params }) => {
      if (!sockets.has(peer)) {
        sockets.add(peer);
        peer.onClose(() => sockets.delete(peer));
      }
      if (store.handle({ peer, id: request, method, params })) return true;
      if (method !== "thread/resume") return false;
      peer.send(
        JSON.stringify({
          id: request,
          result: {
            thread: {
              id,
              name: "Clipboard sample",
              cwd: "/workspace",
              status: { type: "idle" },
              canAcceptDirectInput: true,
            },
            initialTurnsPage: { data: [history], nextCursor: null },
          },
        }),
      );
      return true;
    }),
    store,
    notify(method, params, request) {
      const event = JSON.stringify({
        method,
        params: { threadId: id, ...params },
        id: request,
      });
      for (const peer of sockets) peer.send(event);
    },
  };
}
const selected = (p) => p.evaluate(() => getSelection().toString());
const menu = (p) => p.locator("#selection-menu");
const rawItem = (p) =>
  menu(p).getByRole("menuitem", { name: "Copy raw text", exact: true });
const markdownItem = (p) =>
  menu(p).getByRole("menuitem", { name: "Copy Markdown", exact: true });
async function expectClipboard(p, text) {
  await p.waitForFunction(
    async (text) => (await navigator.clipboard.readText()) === text,
    text,
  );
}
async function resizeOpenMenu(page, size, choice) {
  await choice.focus();
  await page.setViewportSize(size);
  await page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      ),
  );
  assert(await menu(page).isVisible());
  assert(await choice.evaluate((el) => el === document.activeElement));
  assert(
    await menu(page).evaluate((el) => {
      const box = el.getBoundingClientRect(),
        view = visualViewport;
      return (
        box.left >= view.offsetLeft + 3 &&
        box.top >= view.offsetTop + 3 &&
        box.right <= view.offsetLeft + view.width - 3 &&
        box.bottom <= view.offsetTop + view.height - 3
      );
    }),
  );
}
async function selectText(locator, from = 0, to = null) {
  await locator.scrollIntoViewIfNeeded();
  await locator.evaluate(
    (el, { from, to }) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT),
        nodes = [];
      for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
      function point(i) {
        for (const n of nodes) {
          if (i <= n.length) return [n, i];
          i -= n.length;
        }
        throw Error("Offset outside text");
      }
      const range = new Range();
      range.setStart(...point(from));
      range.setEnd(...point(to ?? el.textContent.length));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    },
    { from, to },
  );
}
async function copyMenu(p, format, point) {
  point ??= await p.evaluate(() => {
    const rect = [...getSelection().getRangeAt(0).getClientRects()].find(
      (r) => r.width > 2 && r.height > 0,
    );
    return {
      x: rect.x + Math.min(3, rect.width / 2),
      y: rect.y + rect.height / 2,
    };
  });
  await p.mouse.click(point.x, point.y, { button: "right" });
  await rawItem(p).waitFor();
  await markdownItem(p).waitFor();
  await (format === "raw" ? rawItem(p) : markdownItem(p)).click();
  await menu(p).waitFor({ state: "hidden" });
}
async function rightClickWord(locator) {
  await locator.scrollIntoViewIfNeeded();
  const xy = await locator.evaluate((n) => {
    const r = new Range();
    r.setStart(n.firstChild, 1);
    r.setEnd(n.firstChild, 2);
    const rect = r.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  });
  await locator.page().mouse.click(xy.x, xy.y, { button: "right" });
}
async function drag(locator, from, to) {
  await locator.scrollIntoViewIfNeeded();
  const endpoints = await locator.evaluate(
    (el, [from, to]) => {
      const n = el.firstChild;
      return [from, to].map((i, index) => {
        const r = new Range();
        r.setStart(n, index ? i - 1 : i);
        r.setEnd(n, index ? i : i + 1);
        const box = r.getBoundingClientRect();
        return {
          x: index ? box.right - 0.2 : box.left + 0.2,
          y: box.top + box.height / 2,
        };
      });
    },
    [from, to],
  );
  const mouse = locator.page().mouse;
  await mouse.move(endpoints[0].x, endpoints[0].y);
  await mouse.down();
  await mouse.move(endpoints[1].x, endpoints[1].y, { steps: 12 });
  await mouse.up();
}
async function copyAcrossRows(p) {
  await p.evaluate(() => {
    const start = document.querySelector(
      '[data-item-id="answer"] p:last-child strong',
    ).firstChild;
    const end = document.querySelector('[data-item-id="next"] p em').firstChild;
    const r = new Range();
    r.setStart(start, 0);
    r.setEnd(end, end.length);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  });
}
async function run(browser) {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 840 },
    permissions: ["clipboard-read", "clipboard-write"],
  });
  try {
    const p = await ctx.newPage(),
      host = sample();
    await host.setup(p);
    await p.goto(`${origin}/?thread=${id}#token=test`);
    await p.bringToFront();
    const answer = p.locator('[data-item-id="answer"]'),
      line = answer.locator("p").first(),
      bold = line.locator("strong");
    await bold.waitFor();
    const copyReply = answer.getByRole("button", {
      name: "Copy reply",
      exact: true,
    });
    assert.equal(
      await copyReply.count(),
      1,
      "each older reply offers its own copy action",
    );
    await answer.hover();
    await copyReply.click();
    await expectClipboard(p, rawReply);
    await p.evaluate(() => {
      window.lastRightClick = null;
      document.addEventListener("contextmenu", (e) => {
        window.lastRightClick = e.defaultPrevented;
      });
      getSelection().removeAllRanges();
    });
    await rightClickWord(line.locator("em"));
    assert(!(await menu(p).isVisible()));
    assert.equal(await p.evaluate(() => window.lastRightClick), false);
    await drag(bold, 1, 6);
    assert.equal(await selected(p), "oss g");
    await p.keyboard.press("Control+c");
    await expectClipboard(p, "oss g");
    await copyMenu(p, "markdown");
    await expectClipboard(p, "**oss g**");
    assert.deepEqual(host.store.updates, []);
    await save(p, { copyFormat: "markdown" });
    await answer.hover();
    await copyReply.click();
    await expectClipboard(p, markdownReply);
    const prompt = p.locator('[data-item-id="prompt"]');
    await prompt.hover();
    await prompt.getByRole("button", { name: "Copy prompt" }).click();
    await expectClipboard(p, "Plain **prompt**.");
    await selectText(line);
    await p.keyboard.press("Control+c");
    await expectClipboard(p, paragraph);
    // Both Ctrl+C and Cmd+C reach the browser's cancelable copy event.
    const transferred = await p.evaluate(() => {
      const data = new DataTransfer();
      const event = new ClipboardEvent("copy", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      });
      document.activeElement.dispatchEvent(event);
      return {
        handled: event.defaultPrevented,
        text: data.getData("text/plain"),
        markdown: data.getData("text/markdown"),
      };
    });
    assert.deepEqual(transferred, {
      handled: true,
      text: paragraph,
      markdown: paragraph,
    });
    const plain = await selected(p);
    await copyMenu(p, "raw");
    await expectClipboard(p, plain);
    assert.deepEqual(host.store.updates, [{ copyFormat: "markdown" }]);
    await selectText(line.locator("a").last(), 1, 4);
    await copyMenu(p, "markdown");
    await expectClipboard(p, `[ote](${local})`);
    await selectText(answer.getByText("Result heading", { exact: true }));
    await p.keyboard.press("Control+c");
    await expectClipboard(p, "## Result heading");
    await selectText(p.locator("#conversation-title"));
    await copyMenu(p, "raw");
    await expectClipboard(p, "Clipboard sample");

    const last = answer.locator("p").last(),
      next = p.locator('[data-item-id="next"] p');
    await last.scrollIntoViewIfNeeded();
    await copyAcrossRows(p);
    const joined = await selected(p);
    await copyMenu(p, "raw");
    await expectClipboard(p, joined);
    assert(joined.includes("row end") && joined.includes("row begins"));
    await copyAcrossRows(p);
    await p.keyboard.press("Control+c");
    await expectClipboard(p, "**row end**.\n\nCodex\n\nNext *row begins*");
    await selectText(next.locator("em"));
    await p.keyboard.press("Shift+F10");
    await markdownItem(p).waitFor();
    await p.keyboard.press("Escape");
    await menu(p).waitFor({ state: "hidden" });
    assert.equal(await selected(p), "row begins");
    await p.locator("#conversation-title").click({ button: "right" });
    assert(!(await menu(p).isVisible()));
    await selectText(bold, 1, 6);
    await rightClickWord(line.locator("em"));
    assert(!(await menu(p).isVisible()));
    assert.equal(await p.evaluate(() => window.lastRightClick), false);
    await selectText(next.locator("em"));
    await p.keyboard.press("Shift+F10");
    await markdownItem(p).waitFor();
    await p.keyboard.press("End");
    await p.keyboard.press("Enter");
    await expectClipboard(p, "*row begins*");

    const command = p.locator('details[data-item-id="command"]');
    const group = command.locator(
      'xpath=ancestor::details[contains(@class,"activity-group")]',
    );
    if ((await group.count()) && !(await group.evaluate((n) => n.open)))
      await group.locator(":scope > summary").click();
    await command.locator(":scope > summary").click();
    const output = command.locator(".command-output");
    await selectText(output);
    await copyMenu(p, "markdown");
    await expectClipboard(p, "````text\nline 1\n``` embedded\nline 3\n````");
    await selectText(command.locator(".command"));
    await p.keyboard.press("Control+c");
    await expectClipboard(p, "```sh\nnode sample.js\n```");

    const edit = p.locator("#message");
    await edit.fill("Draft **literal** remains");
    await edit.evaluate((n) => {
      n.focus();
      n.setSelectionRange(6, 17);
    });
    await p.keyboard.press("Control+c");
    await expectClipboard(p, "**literal**");
    await edit.press("Shift+F10");
    await markdownItem(p).waitFor();
    await resizeOpenMenu(p, { width: 1279, height: 839 }, markdownItem(p));
    await edit.evaluate((field) => field.setSelectionRange(0, 5));
    await p.keyboard.press("Enter");
    await expectClipboard(p, "**literal**");
    assert.equal(await edit.inputValue(), "Draft **literal** remains");
    host.notify(
      "item/tool/requestUserInput",
      {
        turnId: "turn",
        questions: [
          {
            id: "response",
            header: "Note",
            question: "Provide a sample",
            options: [],
          },
        ],
      },
      77,
    );
    const field = p.getByRole("textbox", { name: "Provide a sample" });
    await field.fill("Response `token`");
    await field.evaluate((n) => n.setSelectionRange(9, 16));
    await p.keyboard.press("Control+c");
    await expectClipboard(p, "`token`");
    host.notify("serverRequest/resolved", { requestId: 77 });
    await field.waitFor({ state: "detached" });

    await p.locator("#show-diff").click();
    const diff = p.locator("#diff-changes pre.diff").first();
    await diff.waitFor();
    await selectText(diff.locator(".added"));
    const rawDiff = await selected(p);
    await copyMenu(p, "markdown");
    await expectClipboard(p, "```diff\n" + rawDiff.trimEnd() + "\n```");
    assert(await p.locator("#diff-panel").evaluate((n) => n.open));
    const deep = new URL(p.url());
    deep.searchParams.set("view", "diff");
    deep.hash = "token=test";
    const detached = await ctx.newPage();
    await host.setup(detached);
    await detached.goto(deep.href);
    await detached.bringToFront();
    const child = detached.locator("#diff-changes pre.diff .removed").first();
    await child.waitFor();
    await selectText(child);
    const removed = await selected(detached);
    await copyMenu(detached, "markdown");
    await expectClipboard(detached, "```diff\n" + removed.trimEnd() + "\n```");
    assert(await detached.locator("#diff-panel").evaluate((n) => n.open));
    assert.equal(new URL(detached.url()).searchParams.get("view"), "diff");
    await detached.close();
    await p.bringToFront();
    await p.keyboard.press("Escape");
    await p.locator("#diff-panel").waitFor({ state: "hidden" });
    const note = line.locator("a").last();
    await selectText(note);
    await rightClickWord(note);
    const staleOpen = menu(p).getByRole("menuitem", {
      name: "Open preview",
      exact: true,
    });
    await staleOpen.waitFor();
    await note.evaluate((anchor) => {
      const changed = new URL(anchor.href);
      changed.searchParams.set("line", "42");
      anchor.href = changed;
      document
        .querySelector('#selection-menu [data-file-action="open"]')
        .click();
    });
    assert(!new URL(p.url()).searchParams.has("file"));
    assert(await p.locator("#file-preview").isHidden());
    await p.keyboard.press("Escape");
    await selectText(bold, 1, 6);
    await rightClickWord(bold);
    await markdownItem(p).waitFor();
    host.notify("item/completed", {
      turnId: "turn",
      item: {
        id: "answer",
        type: "agentMessage",
        text: "A replacement reply.",
      },
    });
    await answer.getByText("A replacement reply.", { exact: true }).waitFor();
    await resizeOpenMenu(p, { width: 1210, height: 780 }, markdownItem(p));
    await p.keyboard.press("Enter");
    await expectClipboard(p, "**oss g**");
    const commandText = command.locator(".command");
    await selectText(commandText);
    await p.evaluate(() => {
      Object.defineProperty(navigator.clipboard, "writeText", {
        configurable: true,
        value: undefined,
      });
    });
    await copyMenu(p, "markdown");
    await expectClipboard(p, "```sh\nnode sample.js\n```");
  } finally {
    await ctx.close();
  }
}
async function touch(browser) {
  const ctx = await browser.newContext({
    viewport: { width: 320, height: 720 },
    isMobile: true,
    hasTouch: true,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  try {
    const p = await ctx.newPage(),
      host = sample();
    await host.setup(p);
    await p.goto(`${origin}/?thread=${id}#token=test`);
    const line = p.locator('[data-item-id="answer"] p').first();
    await line.waitFor();
    const copy = p
      .locator('[data-item-id="answer"]')
      .getByRole("button", { name: "Copy reply" });
    const rect = await copy.boundingBox();
    assert(rect.width >= 24 && rect.height >= 24);
    await copy.tap();
    await expectClipboard(p, rawReply);
    const editor = p.locator("#message");
    const draft = "Revise **this** draft";
    await editor.fill(draft);
    await editor.tap();
    await p.keyboard.press("Control+a");
    assert(await editor.evaluate((field) => document.activeElement === field));
    assert(!(await menu(p).isVisible()));
    await p.keyboard.press("Control+c");
    await expectClipboard(p, draft);
    await p.keyboard.press("Backspace");
    assert.equal(await editor.inputValue(), "");
    await editor.fill(draft);
    await p.keyboard.press("Control+a");
    await p.keyboard.press("Shift+F10");
    await markdownItem(p).waitFor();
    await p.keyboard.press("Escape");
    await p.keyboard.type("Updated draft");
    assert.equal(await editor.inputValue(), "Updated draft");
    await editor.fill("");
    await selectText(line);
    const wraps = await p.evaluate(
      () =>
        new Set(
          [...getSelection().getRangeAt(0).getClientRects()].map((rect) =>
            Math.round(rect.top),
          ),
        ).size,
    );
    assert(wraps > 1, "The selected passage must wrap at 320px");
    const point = await p.evaluate(() => {
      const rect = getSelection().getRangeAt(0).getClientRects()[0];
      return { x: rect.x + 2, y: rect.y + rect.height / 2 };
    });
    await p.locator('[data-item-id="answer"]').evaluate(
      (n, point) =>
        n.dispatchEvent(
          new PointerEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            pointerType: "touch",
            button: 2,
            clientX: point.x,
            clientY: point.y,
          }),
        ),
      point,
    );
    await markdownItem(p).waitFor();
    await resizeOpenMenu(p, { width: 700, height: 390 }, markdownItem(p));
    await markdownItem(p).tap();
    await expectClipboard(p, paragraph);
  } finally {
    await ctx.close();
  }
}
async function fencedBlocks(browser, mobile) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 320 : 1280, height: 740 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  const code = "\tconst label = 'café & <';  \n\n",
    diff = patch.replace("+new line", "+new line  ");
  const markdown = `Two examples.\n\n\`\`\`js\n${code}\`\`\`\n\nThen apply this change.\n\n\`\`\`diff\n${diff}\`\`\`\n\n[Open examples](docs/examples.md)`;
  const use = (btn) => (mobile ? btn.tap() : btn.press("Enter"));
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        get() {
          if (window.clipMode === "missing") return undefined;
          return {
            async writeText(text) {
              if (window.clipMode === "hold")
                await new Promise((_, reject) => {
                  window.denyCopy = () => reject(new Error("Late denial"));
                });
              if (window.clipMode === "denied")
                throw new DOMException("Clipboard denied", "NotAllowedError");
              window.copied = text;
            },
          };
        },
      });
    });
    const host = sample({
      ...turn,
      items: [{ id: "example", type: "agentMessage", text: markdown }],
    });
    await host.setup(page);
    await page.route(`${origin}/local-file/preview`, (route) =>
      route.fulfill({
        json: {
          path: "/workspace/docs/examples.md",
          name: "examples.md",
          kind: "text",
          text: markdown,
          size: Buffer.byteLength(markdown),
          truncated: false,
        },
      }),
    );
    await page.goto(`${origin}/?thread=${id}#token=test`);
    const reply = page.locator('[data-item-id="example"]'),
      preview = page.locator("#file-preview[open]");
    async function copyBlock(container, language, expected, mode) {
      await page.evaluate((mode) => {
        window.clipMode = mode;
        delete window.copied;
      }, mode);
      const block = container.locator(
          `.code-block[data-language="${language}"]`,
        ),
        button = block.locator(".copy-code");
      await button.waitFor();
      if (mobile) {
        const box = await button.boundingBox();
        assert(
          box.width >= 44 && box.height >= 44,
          "Copy code needs a 44px touch target",
        );
      }
      await use(button);
      if (mode === "success") {
        await block.getByRole("button", { name: "Code copied" }).waitFor();
        assert.equal(await page.evaluate(() => window.copied), expected);
        return;
      }
      const dialog = page.getByRole("dialog", {
        name: "Clipboard unavailable",
      });
      const field = dialog.getByRole("textbox", {
        name: "Copy this code block",
      });
      await field.waitFor();
      assert.deepEqual(
        await field.evaluate((el) => [
          el.value,
          el.readOnly,
          el === document.activeElement,
          el.selectionStart,
          el.selectionEnd,
        ]),
        [expected, true, true, 0, expected.length],
      );
      assert.equal(await button.getAttribute("aria-label"), "Copy code");
      assert.equal(await page.evaluate(() => window.copied), undefined);
      await use(dialog.getByRole("button", { name: "Close" }));
      assert(await container.isVisible());
    }
    await copyBlock(reply, "js", code, "success");
    await copyBlock(reply, "js", code, "denied");
    const jsButton = reply.locator('[data-language="js"] .copy-code');
    async function holdCopy() {
      await page.evaluate(() => {
        window.clipMode = "hold";
        delete window.denyCopy;
      });
      await use(jsButton);
      await page.waitForFunction(() => Boolean(window.denyCopy));
    }
    await holdCopy();
    await use(page.getByRole("button", { name: "Preferences", exact: true }));
    const preferences = page.getByRole("dialog", {
      name: "Preferences",
      exact: true,
    });
    await use(preferences.locator("#header-preferences summary"));
    const draft = preferences.getByLabel("Installation name");
    await draft.fill("Unsaved label");
    await page.evaluate(() => window.denyCopy());
    assert(
      await preferences.isVisible(),
      "A late clipboard denial replaced Preferences",
    );
    assert.equal(await draft.inputValue(), "Unsaved label");
    await use(preferences.getByRole("button", { name: "Cancel", exact: true }));
    await holdCopy();
    await copyBlock(reply, "js", code, "success");
    await page.evaluate(() => window.denyCopy());
    assert.equal(await jsButton.getAttribute("aria-label"), "Code copied");
    assert(
      await page
        .getByRole("dialog", { name: "Clipboard unavailable" })
        .isHidden(),
    );
    await page.evaluate(() => (window.clipMode = "missing"));
    await use(reply.getByRole("link", { name: "Open examples" }));
    await copyBlock(preview, "diff", diff, "missing");
    await copyBlock(preview, "diff", diff, "success");
  } finally {
    await page.close();
  }
}

async function wholeMessage(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1280, height: 720 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  const text =
    "## Example\n\n```js\nconst value = 42;\n\n```\n\n```text\n\n```\n\n| Name | Count |\n| --- | --- |\n| Tools | 2 |";
  try {
    await ctx.addInitScript(() =>
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (s) => {
            window.copied = s;
          },
        },
      }),
    );
    const page = await ctx.newPage(),
      host = sample({
        ...turn,
        items: [{ id: "sample", type: "plan", text }, ...turn.items],
      });
    await host.setup(page);
    await page.goto(`${origin}/?thread=${id}#token=test`);
    const article = page.locator('[data-item-id="sample"]');
    const copy = article.getByRole("button", { name: "Copy plan" });
    if (mobile) {
      const box = await copy.boundingBox();
      assert(box.width >= 44 && box.height >= 44);
    } else await article.hover();
    await copy.click();
    await page.waitForFunction(() => window.copied !== undefined);
    assert.equal(
      await page.evaluate(() => window.copied),
      "Example\n\nconst value = 42;\n\n\nName\tCount\nTools\t2",
    );
    await save(page, { copyFormat: "markdown" });
    if (!mobile) await article.hover();
    await copy.click();
    await page.waitForFunction(() => window.copied.startsWith("##"));
    assert.equal(await page.evaluate(() => window.copied), text);
    await page.evaluate(
      () =>
        (navigator.clipboard.writeText = async () => {
          throw Error("Clipboard permission denied");
        }),
    );
    await copy.click();
    const field = page
      .getByRole("dialog", { name: "Clipboard unavailable" })
      .getByRole("textbox", { name: "Copy this plan" });
    assert.equal(await field.inputValue(), text);
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      navigator.clipboard.writeText = async (s) => {
        window.copied = s;
      };
    });
    host.notify("turn/plan/updated", {
      turnId: turn.id,
      explanation: "Check **outputs**.",
      plan: [
        { step: "Read the file", status: "completed" },
        { step: "Run the check", status: "inProgress" },
        { step: "Report results", status: "pending" },
      ],
    });
    const updated = page
      .locator('#history article[data-item-type="plan"]')
      .filter({ hasText: "Run the check" });
    await updated.getByRole("button", { name: "Copy plan" }).click();
    await page.waitForFunction(() => window.copied.includes("Report results"));
    assert.equal(
      await page.evaluate(() => window.copied),
      "Check **outputs**.\n\n1. Completed. Read the file\n2. In progress. Run the check\n3. Pending. Report results",
    );
    console.log(`${mobile ? "Touch" : "Desktop"} whole-message copy passed`);
  } finally {
    await ctx.close();
  }
}
(async () => {
  const safari = process.argv.includes("--webkit");
  const b = await (safari ? webkit : chromium).launch(
    safari ? {} : { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH },
  );
  try {
    if (!safari) {
      await run(b);
      await touch(b);
    }
    for (const mobile of [false, true]) {
      await wholeMessage(b, mobile);
      await fencedBlocks(b, mobile);
    }
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
