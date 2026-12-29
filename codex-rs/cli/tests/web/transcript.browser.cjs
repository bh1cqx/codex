// Run with Playwright installed and CHROMIUM_EXECUTABLE_PATH set for a custom browser.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium, webkit } = require("playwright");

const assets = path.resolve(__dirname, "../../src/agents_web");
const fixturePatch =
  "@@ -1,3 +1,4 @@\r\n context\r\n more context\n-old 🪴\r\n+new 🪴\r\n+newer";
function mockDaemon(patch) {
  const status = [
    "active",
    "active",
    "active",
    "idle",
    "notLoaded",
    "systemError",
  ];
  const threads = status.map((type, i) => ({
    id: `thread-${i}`,
    name: `Session ${i}`,
    cwd: `/project/${i % 2}`,
    path: `/fixture/sessions/thread-${i}.jsonl`,
    model: "example",
    updatedAt: 100 - i,
    status: {
      type,
      activeFlags:
        i === 1 ? ["waitingOnApproval"] : i === 2 ? ["waitingOnUserInput"] : [],
    },
    historyMode: "paginated",
    canAcceptDirectInput: true,
  }));
  const thoughts = ["**Read the code**", "**Check the cases**"];
  const items = [
    {
      id: "u",
      type: "userMessage",
      content: [
        { type: "text", text: "Show the $results." },
        { type: "skill", name: "results", path: "/skills/results" },
        {
          type: "image",
          url: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
        },
        { type: "localImage", path: "/project/input.png" },
        { type: "image", url: "https://example.invalid/test.png" },
      ],
    },
    ...thoughts.map((text, i) => ({
      id: `r${i}`,
      type: "reasoning",
      summary: [text],
      content: [],
    })),
    {
      id: "c",
      type: "commandExecution",
      command: "rg results",
      status: "failed",
      cwd: "/project",
      exitCode: 2,
      durationMs: 1200,
      aggregatedOutput: "No such file",
    },
    {
      id: "r2",
      type: "reasoning",
      summary: [],
      content: ["Try the other file."],
    },
    {
      id: "f",
      type: "fileChange",
      changes: [
        {
          path: "result.txt",
          kind: { type: "update" },
          diff: patch,
        },
      ],
    },
    {
      id: "a",
      type: "agentMessage",
      text: [
        "## Results",
        "**Use `code`** and *emphasis*",
        "[Docs](https://example.org) and [unsafe](javascript:alert)",
        "<script>danger()</script>",
        "| Heading | Value |\n|---|---|\n| a\\|b | `c|d` |",
        "3. Third\n   - [x] Done",
        "```js\nconst tag = '<script>';\n```",
      ].join("\n\n"),
    },
  ];
  const turn = { id: "turn", status: "inProgress", items };
  let pinnedId = null;
  window.sentInputs = [];
  window.WebSocket = class extends EventTarget {
    constructor() {
      super();
      this.readyState = 0;
      window.peer = this;
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      });
    }
    deliver(value) {
      this.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify(value) }),
      );
    }
    close() {
      this.readyState = 3;
    }
    send(input) {
      const { id, method, params } = JSON.parse(input);
      if (id == null || !method) return;
      if (["turn/start", "turn/steer", "thread/queue/add"].includes(method)) {
        if (window.rejectImage) {
          window.rejectImage = false;
          queueMicrotask(() =>
            this.deliver({
              id,
              error: { message: "Synthetic pre-submit rejection" },
            }),
          );
          return;
        }
        window.sentInputs.push(params.input);
      }
      const thread = threads.find((t) => t.id === params?.threadId);
      let result = {};
      if (method === "initialize") result = { webSavedOpening: true };
      if (method === "web/session/opening" && thread) result = { threadId: thread.id };
      if (method === "web/permissionModes/list") result = { modes: [] };
      if (method === "web/preferences/get")
        result = {
          colorScheme: "system",
          palette: "github",
          activityGroups: "auto",
        };
      if (method === "model/list") result = { data: [], nextCursor: null };
      if (method === "thread/list")
        result = {
          data: params.sourceKinds?.length
            ? []
            : params.sectionId
              ? threads.filter((row) => row.id === pinnedId)
              : threads,
          nextCursor: null,
        };
      if (method === "thread/section/move")
        pinnedId = params.sectionId ? params.threadId : null;
      if (method === "thread/list" && params.archived)
        result = params.cursor
          ? {
              data: [
                { id: "archived", name: "Mixed CASE archive", cwd: "/fixture" },
              ],
              nextCursor: null,
            }
          : {
              data: [{ id: "other", name: "Other session" }],
              nextCursor: "older",
            };
      if (method === "web/scheduledWakes") {
        const future = new Date();
        future.setDate(future.getDate() + 1);
        future.setHours(21, 2, 3, 0);
        const wake = {
          atMs: future.getTime(),
          unit: "sample.timer",
          check: false,
        };
        result = {
          wakes: {
            "thread-0": wake,
            "thread-3": wake,
            "thread-4": { ...wake, check: true },
          },
        };
      }
      if (method === "web/threadFileSearch") {
        window.mentionRequest = params;
        result = {
          files: [{ path: "docs/review notes.md", match_type: "file" }],
        };
      }
      if (method === "thread/read") result = { thread };
      if (method === "web/threadContext") {
        result = { tokenUsage: window.savedRuntime?.[params.threadId] ?? null };
        if (window.holdContextFor === params.threadId) {
          window.releaseContext = () => this.deliver({ id, result });
          return;
        }
      }
      if (
        ["thread/loaded/list", "skills/list", "thread/queue/list"].includes(
          method,
        )
      )
        result = { data: [], nextCursor: null };
      if (method === "thread/turns/list")
        result = { data: [turn], nextCursor: null };
      if (method === "thread/items/list")
        result = {
          data: items.toReversed().map((item) => ({ item })),
          nextCursor: null,
        };
      if (method === "thread/resume")
        result = {
          thread,
          model:
            thread.id === "thread-3" ? "example-medium-context" : "example",
          reasoningEffort: thread.id === "thread-3" ? "high" : "low",
          initialTurnsPage: { data: [turn], nextCursor: null },
        };
      queueMicrotask(() => this.deliver({ id, result }));
    }
  };
}
async function serveFixture(page) {
  await page.route("http://127.0.0.1:3001/**", (route) => {
    const file =
      new URL(route.request().url()).pathname.slice(1) || "index.html";
    const ext = path.extname(file);
    if (![".css", ".js", ".html"].includes(ext)) return route.abort();
    const files = file === "style.css" ? [file, "navigation.css"] : [file];
    return route.fulfill({
      body: files
        .map((name) => fs.readFileSync(path.join(assets, name), "utf8"))
        .join("\n"),
      contentType: {
        ".css": "text/css",
        ".js": "application/javascript",
        ".html": "text/html",
      }[ext],
    });
  });
  await page.addInitScript(mockDaemon, fixturePatch);
}

async function verifyRecallUndo(browser, width) {
  const phone = width < 600;
  const page = await browser.newPage({
    viewport: { width, height: 800 },
    hasTouch: phone,
    isMobile: phone,
  });
  try {
    await serveFixture(page);
    await page.goto("http://127.0.0.1:3001/#token=example");
    await page.locator(".session-row").first().click();
    await page.locator('#messages [data-item-id="u"]').waitFor();
    const composer = page.locator("#message:enabled");
    const undo = page.getByRole("button", { name: "Undo recall", exact: true });
    const redo = page.getByRole("button", { name: "Redo recall", exact: true });
    const previous = "Unsent notebook draft\nKeep the next line.";
    const recalled = "Show the $results.";
    async function expectDraft(value, start, end, direction) {
      assert.deepEqual(
        await composer.evaluate((field) => ({
          value: field.value,
          start: field.selectionStart,
          end: field.selectionEnd,
          focused: document.activeElement === field,
        })),
        { value, start, end, focused: true },
      );
      if (direction)
        assert.equal(
          await composer.evaluate((field) => field.selectionDirection),
          direction,
        );
    }
    await composer.focus();
    await page.keyboard.type("Unsent notebook draft");
    await composer.press("Shift+Enter");
    await page.keyboard.type("Keep the next line.");
    await composer.evaluate((field) =>
      field.setSelectionRange(3, 12, "backward"),
    );
    await composer.press("Control+r");
    const search = page.locator("#navigator-search");
    await search.fill("$results");
    if (phone) await page.locator("#navigator-list [role=option]").tap();
    else {
      await page.locator('#navigator-list [role="option"][aria-selected="true"]')
        .filter({ hasText: "$results" }).waitFor();
      await search.press("Enter");
    }
    await expectDraft(recalled, recalled.length, recalled.length);
    assert(
      await undo.isVisible(),
      "Recall must offer to undo the draft replacement",
    );
    if (phone) {
      const box = await undo.boundingBox();
      assert(box.width >= 44 && box.height >= 44);
      await undo.tap();
    } else await composer.press("Control+z");
    await expectDraft(previous, 3, 12, "backward");
    if (phone) await redo.tap();
    else await composer.press("Control+Shift+z");
    await expectDraft(recalled, recalled.length, recalled.length);
    await composer.press("Control+z");
    await composer.press("Control+y");
    await expectDraft(recalled, recalled.length, recalled.length);
    await page.keyboard.type(" More");
    assert.equal(await undo.isVisible(), false);
    assert.equal(await redo.isVisible(), false);
    await composer.press("Control+z");
    await expectDraft(recalled, recalled.length, recalled.length);
    await composer.press("Control+Shift+z");
    assert.equal(await composer.inputValue(), `${recalled} More`);
    assert.deepEqual(await page.evaluate(() => window.sentInputs), []);
  } finally {
    await page.close();
  }
}

async function verify(browser, width, colorScheme) {
  const context = await browser.newContext({
    viewport: { width, height: 800 },
    colorScheme,
    hasTouch: width < 600,
    isMobile: width < 600,
    timezoneId: "America/Los_Angeles",
  });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.stack || e.message));
    await serveFixture(page);
    await page.goto("http://127.0.0.1:3001/#token=example");
    const rows = page.locator("#session-list .session-row");
    await rows.first().waitFor();
    assert.equal(await rows.count(), 6);
    await page.locator("#switch-session").click();
    await page.locator("#navigator-archive").click();
    await page.locator("#navigator-search").fill("mIxEd CaSe");
    await page
      .getByRole("gridcell", { name: "Restore and open Mixed CASE archive" })
      .waitFor();
    await page.locator("#navigator-search").press("Escape");
    assert.match(
      await page.locator('[data-thread-id="thread-3"] .pill').textContent(),
      /Wakes at 21:02:03 · /,
    );
    assert.match(
      await page.locator('[data-thread-id="thread-4"] .pill').textContent(),
      /Checks at 21:02:03 · /,
    );
    assert.equal(
      await page.locator('[data-thread-id="thread-0"] .pill').textContent(),
      "Working",
    );
    const colors = await rows.locator(".pill").evaluateAll((pills) =>
      pills.map((pill) => ({
        status: pill.dataset.status,
        fg: getComputedStyle(pill).color,
        bg: getComputedStyle(pill).backgroundColor,
      })),
    );
    assert.deepEqual(colors.map((c) => c.status).sort(), [
      "approval",
      "error",
      "idle",
      "input",
      "saved",
      "working",
    ]);
    assert.equal(new Set(colors.map(({ fg, bg }) => `${fg}/${bg}`)).size, 6);
    for (const { status, fg, bg } of colors) {
      const lum = (rgb) =>
        rgb
          .match(/\d+/g)
          .slice(0, 3)
          .map((v) => v / 255)
          .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
          .reduce((v, n, i) => v + n * [0.2126, 0.7152, 0.0722][i], 0);
      const a = lum(fg),
        b = lum(bg);
      assert.ok(
        (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5,
        `${status} contrast in ${colorScheme}`,
      );
    }
    for (const [filter, count] of [
      ["attention", 3],
      ["idle", 1],
      ["saved", 1],
      ["all", 6],
    ]) {
      const choice = page.locator(`#filters button[data-filter=${filter}]`);
      if (await choice.isVisible()) await choice.click();
      else await page.locator("#more-filters").selectOption(filter);
      await page.waitForFunction(
        (n) => document.querySelectorAll(".session-row").length === n,
        count,
      );
    }
    await page.getByLabel("Group sessions").selectOption("project");
    await page.locator(".group-row").first().waitFor();
    assert.equal(await page.locator(".group-row").count(), 2);
    await page
      .locator('li:has(.session-row[data-thread-id="thread-4"]) .row-pin')
      .click();
    for (const mode of ["project", "status", "recent"]) {
      await page.getByLabel("Group sessions").selectOption(mode);
      await page.waitForFunction(
        () =>
          document.querySelector(".group-row .group-label")?.textContent ===
            "Pinned" &&
          document.querySelector(".session-row")?.dataset.threadId ===
            "thread-4",
      );
    }
    await page
      .locator('li:has(.session-row[data-thread-id="thread-4"]) .row-pin')
      .click();
    await page.waitForFunction(() => !document.querySelector(".group-row"));
    await rows.first().click();
    const user = page.locator('[data-item-id="u"]');
    await user.getByRole("img", { name: "Attached image" }).waitFor();
    assert.equal(await user.locator("img").count(), 1);
    assert.equal(await user.locator("img").getAttribute("loading"), "lazy");
    assert.ok((await user.textContent()).includes("/project/input.png"));
    assert.equal(await user.locator("code").count(), 0);
    const reasoning = page.locator(
      '#messages details[data-item-type="reasoning"]',
    );
    const activities = reasoning
      .first()
      .locator('xpath=ancestor::details[contains(@class,"activity-group")][1]');
    await activities.waitFor();
    if (!(await activities.evaluate((group) => group.open)))
      await activities.locator(":scope > summary").click();
    await reasoning.first().waitFor();
    assert.equal(await reasoning.count(), 2);
    assert.equal(await reasoning.first().getAttribute("open"), null);
    assert.match(
      await reasoning.first().textContent(),
      /Check the cases.*2 steps/,
    );
    await reasoning.first().locator("summary").focus();
    await page.keyboard.press("Enter");
    await reasoning.first().getByText("Read the code").waitFor();
    await page.evaluate(() =>
      peer.deliver({
        method: "item/reasoning/summaryTextDelta",
        params: {
          threadId: "thread-0",
          turnId: "turn",
          itemId: "r1",
          summaryIndex: 0,
          delta: " now",
        },
      }),
    );
    await page.waitForFunction(() =>
      document
        .querySelector('details[data-item-id="r0"][open] .thought')
        ?.textContent.includes("now"),
    );
    assert.ok(
      await reasoning
        .first()
        .locator("summary")
        .evaluate((node) => document.activeElement === node),
    );
    const command = page.locator('[data-item-id="c"]');
    assert.match(await command.textContent(), /Exit 2 · 1.2 s/);
    await command.locator("summary").click();
    await command.getByText("No such file", { exact: true }).waitFor();
    const file = page.locator('[data-item-id="f"]');
    await file.locator("summary").click();
    assert.equal(await file.locator("pre.diff").textContent(), fixturePatch);
    const runs = await file.locator("pre.diff > span").evaluateAll((nodes) =>
      nodes.map((node) => [node.className, node.textContent]),
    );
    assert.deepEqual(runs, [
      ["hunk", "@@ -1,3 +1,4 @@\r\n"],
      ["", " context\r\n more context\n"],
      ["removed", "-old 🪴\r\n"],
      ["added", "+new 🪴\r\n+newer"],
    ]);
    const answer = page.locator('[data-item-id="a"]');
    const messageStyle = (node) => {
      const style = getComputedStyle(node);
      // Chromium may serialize an opaque CSS color-mix() as color(srgb ...) instead of rgb(...).
      const sample = document.createElement("canvas").getContext("2d");
      sample.fillStyle = style.backgroundColor;
      sample.fillRect(0, 0, 1, 1);
      return {
        background: Array.from(sample.getImageData(0, 0, 1, 1).data),
        leadingEdge: parseFloat(style.borderInlineStartWidth),
        trailingEdge: parseFloat(style.borderInlineEndWidth),
      };
    };
    const promptStyle = await user.evaluate(messageStyle);
    const replyStyle = await answer.evaluate(messageStyle);
    const textMetrics = await page.evaluate(() => {
      const root = document.documentElement;
      const palette = root.dataset.palette;
      const measure = (selector) => {
        const style = getComputedStyle(document.querySelector(selector));
        return [parseFloat(style.fontSize), parseFloat(style.lineHeight)];
      };
      const pair = () => [
        measure('[data-item-id="u"] p.plain'),
        measure('[data-item-id="a"] .rich p'),
      ];
      const normal = pair();
      root.dataset.palette = "codex";
      const mono = pair();
      root.dataset.palette = palette;
      return { normal, mono };
    });
    assert.deepEqual(textMetrics.normal, [
      [14, 21],
      [15, 23.25],
    ]);
    assert.deepEqual(textMetrics.mono, [
      [13, 19.5],
      [14, 21],
    ]);
    assert.equal(
      replyStyle.background[3],
      255,
      "Codex reply has an opaque background",
    );
    assert.notDeepEqual(replyStyle.background, promptStyle.background);
    assert(replyStyle.leadingEdge > replyStyle.trailingEdge);
    assert(promptStyle.trailingEdge > promptStyle.leadingEdge);
    assert.equal(
      await answer.getByRole("heading", { name: "Results" }).count(),
      1,
    );
    assert.equal(await answer.getByRole("link").count(), 1);
    assert.equal(await answer.locator("script").count(), 0);
    assert.equal(await answer.locator("strong code").textContent(), "code");
    assert.equal(await answer.locator("em").textContent(), "emphasis");
    assert.deepEqual(await answer.locator("tbody td").allTextContents(), [
      "a|b",
      "c|d",
    ]);
    assert.equal(await answer.locator("ol").getAttribute("start"), "3");
    assert.equal(await answer.locator("ol ul input").isChecked(), true);
    assert.equal(
      await answer.locator("pre code").textContent(),
      "const tag = '<script>';\n",
    );
    const copy = answer.getByRole("button", { name: "Copy code" });
    await page.evaluate(() =>
      Object.defineProperty(navigator.clipboard, "writeText", {
        value: async (v) => {
          window.copied = v;
        },
      }),
    );
    await copy.click();
    assert.equal(
      await page.evaluate(() => window.copied),
      "const tag = '<script>';\n",
    );
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    const fileInput = page.locator("#image-files");
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X6bUAAAAASUVORK5CYII=",
      "base64",
    );
    await fileInput.setInputFiles({
      name: "sample.png",
      mimeType: "image/png",
      buffer: png,
    });
    const previews = page.locator("#attachments img");
    await previews.first().waitFor();
    await page.locator("#back").click();
    await page.locator('[data-thread-id="thread-1"]').click();
    await page.waitForFunction(
      () =>
        document.querySelector("#conversation-title").textContent ===
        "Session 1",
    );
    assert.equal(await previews.count(), 0);
    await page.locator("#back").click();
    await page.locator('[data-thread-id="thread-0"]').click();
    await previews.first().waitFor();
    await page.getByRole("button", { name: "Remove sample.png" }).click();
    await page.evaluate(
      (bytes) => {
        function attach(name, event) {
          const data = new DataTransfer();
          data.items.add(
            new File([new Uint8Array(bytes)], name, { type: "image/png" }),
          );
          if (event === "paste")
            document.querySelector("#message").dispatchEvent(
              new ClipboardEvent("paste", {
                clipboardData: data,
                bubbles: true,
                cancelable: true,
              }),
            );
          else
            document.querySelector("#composer").dispatchEvent(
              new DragEvent("drop", {
                dataTransfer: data,
                bubbles: true,
                cancelable: true,
              }),
            );
        }
        attach("pasted.png", "paste");
        attach("dropped.png", "drop");
      },
      [...png],
    );
    await page.waitForFunction(
      () => document.querySelectorAll("#attachments img").length === 2,
    );
    await page.getByRole("button", { name: "Remove dropped.png" }).click();
    await fileInput.setInputFiles({
      name: "wrong.png",
      mimeType: "image/png",
      buffer: Buffer.from("not a picture"),
    });
    await page.locator("#attachments").getByText("wrong.png", { exact: true }).waitFor();
    assert.equal(await previews.count(), 1);
    await page.getByRole("button", { name: "Remove wrong.png" }).click();
    await page.evaluate(() => {
      window.rejectImage = true;
    });
    await page.locator("#send").click();
    await page.getByText("Synthetic pre-submit rejection").waitFor();
    assert.equal(await previews.count(), 1);
    await page.getByRole("button", { name: "Dismiss notice" }).click();
    await page.locator("#send").click();
    await page.waitForFunction(
      () =>
        window.sentInputs.length &&
        document.querySelector("#attachments").hidden,
    );
    assert.deepEqual(await page.evaluate(() => window.sentInputs.at(-1)), [
      { type: "image", url: `data:image/png;base64,${png.toString("base64")}` },
    ]);
    const draft = page.locator("#message");
    await draft.fill("before @no after");
    await draft.evaluate((field) => {
      field.setSelectionRange(10, 10);
      field.dispatchEvent(new Event("select"));
    });
    const match = page.getByRole("option", {
      name: "docs/review notes.md File",
    });
    await match.waitFor();
    if (width < 600) await match.tap();
    else await draft.press("Tab");
    assert.deepEqual(await page.evaluate(() => window.mentionRequest), {
      threadId: "thread-0",
      query: "no",
    });
    assert.equal(
      await draft.inputValue(),
      'before "docs/review notes.md" after',
    );
    assert.equal(
      await draft.evaluate((f) => f.selectionStart),
      'before "docs/review notes.md" '.length,
    );
    await draft.fill("/diff");
    await draft.press("Control+Enter");
    const diff = page.getByRole("dialog", { name: "Session diff" });
    await diff
      .getByRole("heading", { name: "result.txt", exact: true })
      .waitFor();
    await diff.getByText("Update", { exact: true }).waitFor();
    assert.equal(await diff.locator("pre.diff").textContent(), fixturePatch);
    await page.evaluate(() =>
      peer.deliver({
        method: "turn/diff/updated",
        params: {
          threadId: "thread-0",
          turnId: "turn",
          diff: "diff --git a/result.txt b/result.txt\n--- a/result.txt\n+++ b/result.txt\n@@ -1 +1 @@\n-old\n+newer\n",
        },
      }),
    );
    await diff.getByText("+newer", { exact: true }).waitFor();
    await diff.getByRole("button", { name: "Close" }).click();
    await draft.fill("Keep this pending draft");
    await draft.press("Control+r");
    await page.getByRole("heading", { name: "Recall a prompt" }).waitFor();
    await page.locator("#navigator-search").press("Escape");
    assert.equal(await draft.inputValue(), "Keep this pending draft");
    await page.locator("#command-trigger").click();
    await page
      .locator("#composer-options")
      .getByRole("option", { name: /\/history/ })
      .click();
    await page.getByRole("heading", { name: "Recall a prompt" }).waitFor();
    await page.locator("#navigator-search").fill("$results");
    await page.locator("#navigator-list").getByRole("option").click();
    assert.equal(await draft.inputValue(), "Show the $results.");
    assert.equal(
      await page.evaluate(() => document.activeElement.id),
      "message",
    );
    assert.equal(await page.evaluate(() => window.sentInputs.length), 1);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}
async function verifyRuntime(browser, width) {
  const context = await browser.newContext({
    viewport: { width, height: 760 },
    hasTouch: width < 600,
    isMobile: width < 600,
    locale: "en-US",
  });
  try {
    const page = await context.newPage();
    await serveFixture(page);
    const saved = {
      last: { totalTokens: 18000 },
      total: { totalTokens: 123456 },
      modelContextWindow: 24000,
    };
    await page.addInitScript((prior) => {
      window.savedRuntime = { "thread-3": prior };
    }, saved);
    const header = page.locator("#session-runtime");
    const statusDialog = page.locator("#dialog");
    const name = page.locator("#session-model");
    const effort = page.locator("#session-effort");
    const contextText = page.locator("#session-context");
    const showDetails = async () => {
      if (width < 600) {
        const details = page.getByRole("button", { name: "Session details" });
        await details.waitFor();
        if ((await details.getAttribute("aria-expanded")) === "false")
          await details.tap();
      }
    };
    const waitContext = (text) =>
      contextText.filter({ hasText: text }).waitFor();
    const select = (id) =>
      page.locator(`.session-row[data-thread-id="${id}"]`).click();
    const notify = (method, params) =>
      page.evaluate(
        ([method, params]) => window.peer.deliver({ method, params }),
        [method, params],
      );
    const update = (used, capacity, threadId = "thread-3") =>
      notify("thread/tokenUsage/updated", {
        threadId,
        turnId: "turn",
        tokenUsage: {
          last: used == null ? {} : { totalTokens: used },
          total: { totalTokens: 123456 },
          modelContextWindow: capacity,
        },
      });
    await page.goto("http://127.0.0.1:3001/#token=example");
    await select("thread-3");
    await showDetails();
    await waitContext("50% left");
    assert.equal(await name.innerText(), "example-medium-context");
    assert.match(await effort.innerText(), /high/i);
    await page.reload();
    await showDetails();
    await waitContext("50% left");
    assert.match(await header.ariaSnapshot(), /example-medium-context/i);
    if (width < 600) await header.tap();
    else {
      await header.focus();
      await page.keyboard.press("Enter");
    }
    await statusDialog
      .getByRole("heading", { name: "Session status" })
      .waitFor();
    const facts = await statusDialog.innerText();
    for (const value of [
      "example-medium-context",
      "18,000",
      "24,000",
      "123,456",
      "50%",
    ])
      assert.ok(facts.includes(value), `Missing ${value} in ${facts}`);
    await page.keyboard.press("Escape");
    await statusDialog.waitFor({ state: "hidden" });
    await page.locator("#message").fill("/status");
    await page.locator("#message").press("Enter");
    await statusDialog
      .getByRole("heading", { name: "Session status" })
      .waitFor();
    assert.equal(await statusDialog.innerText(), facts);
    await page.keyboard.press("Escape");

    for (const [used, capacity, expected] of [
      [0, 24000, "100% left"],
      [12000, 24000, "100% left"],
      [23999, 24000, "0% left"],
      [28000, 24000, "0% left"],
      [400, 12000, "0% left"],
      [18000, null, /18(?:K|,000).*used/i],
      [18000, 0, /18(?:K|,000).*used/i],
      [18000, -1, /18(?:K|,000).*used/i],
      [null, 24000, /24(?:K|,000).*window/i],
      [null, null, /unavailable/i],
    ]) {
      await update(used, capacity);
      await waitContext(expected);
    }
    await update(18000, 24000);
    await waitContext("50% left");
    await header.click();
    await notify("thread/settings/updated", {
      threadId: "thread-3",
      threadSettings: {
        model: "other-client-model",
        effort: "xhigh",
        modelProvider: "fixture",
        cwd: "/project/1",
      },
    });
    await name.filter({ hasText: "other-client-model" }).waitFor();
    await effort.filter({ hasText: /xhigh/i }).waitFor();
    await update(21000, 24000);
    await statusDialog.getByText("25%", { exact: true }).waitFor();
    await statusDialog
      .getByText("other-client-model", { exact: true })
      .waitFor();
    await statusDialog.getByText("xhigh", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#back").click();
    await page.evaluate(() => {
      window.holdContextFor = "thread-1";
    });
    await select("thread-1");
    await showDetails();
    await waitContext(/unavailable/i);
    await update(24000, 24000, "thread-3");
    await effort.filter({ hasText: /low/i }).waitFor();
    assert.equal(await name.innerText(), "example");
    assert.doesNotMatch(
      await header.innerText(),
      /other-client-model|xhigh|50%|0%/,
    );
    await page.waitForFunction(
      () => typeof window.releaseContext === "function",
    );
    await update(18000, 24000, "thread-1");
    await waitContext("50% left");
    await page.evaluate(() => window.releaseContext());
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.match(await contextText.innerText(), /50% left/);
    await notify("thread/settings/updated", {
      threadId: "thread-1",
      threadSettings: { model: "unknown-model", effort: null },
    });
    await effort.filter({ hasText: "Default effort" }).waitFor();
    await notify("thread/settings/updated", {
      threadId: "thread-1",
      threadSettings: { model: null, effort: null },
    });
    await effort.filter({ hasText: "Effort unavailable" }).waitFor();
    assert.equal(await name.innerText(), "Model unavailable");
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  } finally {
    await context.close();
  }
}

async function verifyDesktopSwitch(browser) {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 844 },
  });
  try {
    const page = await ctx.newPage();
    await serveFixture(page);
    await page.goto("http://127.0.0.1:3001/#token=example");
    await page.locator(".session-row").first().waitFor();
    const working = page.locator('#session-activity [data-scope="working"]'),
      attention = page.locator('#session-activity [data-scope="attention"]'),
      full = page.getByRole("button", { name: "Switch sessions", exact: true });
    const dialog = page.locator("#navigator"),
      matches = dialog.getByRole("option");
    const enter = async (button, name) => {
      await button.focus();
      await page.keyboard.press("Enter");
      await dialog.getByRole("heading", { name, exact: true }).waitFor();
    };
    await enter(working, "Working sessions");
    await matches.filter({ hasText: "Session 0" }).waitFor();
    assert.equal(await matches.count(), 1);
    await page.keyboard.press("Escape");
    await enter(attention, "Sessions needing you");
    await matches.filter({ hasText: "Session 1" }).waitFor();
    assert.equal(await matches.count(), 3);
    await page.evaluate(() =>
      window.peer.deliver({
        method: "thread/status/changed",
        params: { threadId: "thread-1", status: { type: "idle" } },
      }),
    );
    await matches.filter({ hasText: "Session 1" }).waitFor({ state: "hidden" });
    assert.equal(await matches.count(), 2);
    await dialog.locator("#navigator-search").fill("Session 2");
    await matches.filter({ hasText: "Session 2" }).waitFor();
    await page.keyboard.press("Enter");
    await page
      .getByRole("heading", { name: "Session 2", exact: true })
      .waitFor();
    await enter(full, "Switch sessions");
    await dialog.locator("#navigator-search").fill("Session 3");
    await matches.filter({ hasText: "Session 3" }).waitFor();
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1099, height: 844 });
    await working.waitFor({ state: "hidden" });
    assert(await full.isVisible());
  } finally {
    await ctx.close();
  }
}

(async () => {
  const browser = process.argv.includes("--webkit")
    ? await webkit.launch()
    : await chromium.launch({
        executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
      });
  try {
    for (const width of [1280, 360]) await verifyRecallUndo(browser, width);
    if (process.argv.includes("--recall-undo")) return;
    await verifyDesktopSwitch(browser);
    await verify(browser, 1280, "light");
    await verify(browser, 360, "dark");
    for (const width of [1280, 390, 320]) await verifyRuntime(browser, width);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
