const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const context = await browser.newContext({
    viewport: { width: touch ? 320 : 1360, height: 800 },
    hasTouch: touch,
    isMobile: touch,
  });
  const id = "00000000-0000-4000-8000-000000000001",
    path = "pkg/[id]/(auth)/main.ts:4:2–6:3",
    windows = String.raw`C:\src\sample.ts#L5C2-L7C9`,
    uri = "file:///project/lib/view.rs#L3-L5",
    escapedSpace = "docs/user%20guide.md:5-7",
    escapedName = String.raw`🌊/\_\_init\_\_.py:1-2`,
    plain = "src/plan.js:8-9";
  const source = [
    `Review (${path}), then **${windows}**.`,
    "[src/label.js:1-2](./docs/other.md#L2-L3)",
    "`src/code.rs:1-2` and https://example.invalid/src/remote.js#L1-L2",
    "```text\nsrc/example.rs:2–3\n```",
    "user@example.invalid:4-6 and src/range.js:7-2.",
    "src/__tests__/util.ts:10-11 and https://example.invalid/__tests__/remote.ts:10-11.",
    `See ${uri}, ${escapedSpace} and ${escapedName}.`,
  ].join("\n\n");
  const reads = [],
    downloads = [],
    lines = Array.from({ length: 12 }, (_, n) => `line ${n + 1}`);
  try {
    await fixture([id], ({ method, id: reqId, peer }) => {
      if (method !== "thread/resume") return false;
      peer.send(
        JSON.stringify({
          id: reqId,
          result: {
            thread: {
              id,
              name: "File range examples",
              cwd: "/project",
              status: { type: "idle" },
            },
            initialTurnsPage: {
              data: [
                {
                  id: "turn",
                  status: "completed",
                  plan: {
                    explanation: `Examine ${plain}`,
                    steps: [{ step: `Read ${path}`, status: "pending" }],
                  },
                  items: [
                    {
                      type: "userMessage",
                      id: "prompt",
                      content: [
                        { type: "text", text: "Check src/input.rs:1-2" },
                      ],
                    },
                    { type: "agentMessage", id: "answer", text: source },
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
    await context.route(origin + "/local-file/preview", (r) => {
      const target = r.request().postDataJSON().path;
      reads.push(target);
      return r.fulfill({
        json: {
          path: target,
          name: "main.ts",
          size: 100,
          kind: "text",
          text: lines.join("\n"),
          truncated: false,
        },
      });
    });
    const ticket = "/local-file/download/" + "a".repeat(43);
    await context.route(origin + "/local-file/download", (r) => {
      downloads.push(r.request().postDataJSON().path);
      return r.fulfill({ json: { url: ticket, filename: "main.ts" } });
    });
    await context.route(origin + ticket, (r) =>
      r.fulfill({
        headers: { "Content-Disposition": 'attachment; filename="main.ts"' },
        body: lines.join("\n"),
      }),
    );
    const p = await context.newPage();
    p.setDefaultTimeout(6000);
    await p.goto(origin + "/?thread=" + id + "#token=test");
    const reply = p.locator('[data-item-id="answer"] .rich');
    const bare = reply.getByRole("link", { name: path, exact: true });
    await bare.waitFor();
    const plan = p.locator('[data-item-type="plan"] .rich');
    await plan.getByRole("link", { name: plain, exact: true }).waitFor();
    await plan
      .locator("li")
      .getByRole("link", { name: path, exact: true })
      .waitFor();
    assert.deepEqual(await reply.locator("a").allTextContents(), [
      path,
      windows,
      "src/label.js:1-2",
      "src/__tests__/util.ts:10-11",
      uri,
      escapedSpace,
      "🌊/__init__.py:1-2",
    ]);
    assert.equal(await reply.locator("pre a,code a,a a").count(), 0);
    assert.equal(await p.locator('[data-item-id="prompt"] a').count(), 0);
    const file = new URL(await bare.getAttribute("href"));
    assert.equal(
      file.searchParams.get("file"),
      "/project/pkg/[id]/(auth)/main.ts",
    );
    assert.equal(file.searchParams.get("line"), "4");
    assert.equal(file.searchParams.get("endLine"), "6");
    const win = new URL(await reply.locator("strong a").getAttribute("href"));
    assert.equal(win.searchParams.get("file"), "C:/src/sample.ts");
    assert.equal(win.searchParams.get("line"), "5");
    assert.equal(win.searchParams.get("endLine"), "7");
    for (const [label, path] of [
      [uri, "/project/lib/view.rs"],
      [escapedSpace, "/project/docs/user guide.md"],
      ["🌊/__init__.py:1-2", "/project/🌊/__init__.py"],
    ]) {
      const route = new URL(
        await reply
          .getByRole("link", { name: label, exact: true })
          .getAttribute("href"),
      );
      assert.equal(route.searchParams.get("file"), path);
    }
    const copied = await bare.evaluate(async (el) => {
      const { messageText, selectionMarkdown } = await import(
          "/copy-markdown.js"
        ),
        rich = el.closest(".rich"),
        range = document.createRange();
      range.selectNodeContents(el);
      range.setStart(el.firstChild, 4);
      return [
        messageText(rich, "raw"),
        messageText(rich, "markdown"),
        selectionMarkdown(rich, range),
      ];
    });
    assert(copied[0].includes(`(${path})`));
    assert(copied[1].includes(`(${path})`));
    assert(copied[1].includes(`**${windows}**`));
    assert(
      copied[0].includes(`See ${uri}, ${escapedSpace} and 🌊/__init__.py:1-2.`),
    );
    assert(
      copied[1].includes(`See ${uri}, ${escapedSpace} and ${escapedName}.`),
    );
    assert(!copied[1].includes("?thread="));
    assert.equal(copied[2], path.slice(4));
    const partial = await reply
      .getByRole("link", { name: "🌊/__init__.py:1-2", exact: true })
      .evaluate(async (link) => {
        const { selectionMarkdown } = await import("/copy-markdown.js");
        const range = document.createRange();
        const text = link.firstChild;
        const selections = [[0, 4], [4, 10], [9, 11], [11, text.length]];
        return selections.map(([start, end]) => {
          range.setStart(text, start);
          range.setEnd(text, end);
          return selectionMarkdown(link.closest(".rich"), range);
        });
      });
    assert.deepEqual(partial, [
      String.raw`🌊/\_`,
      String.raw`\_init\_`,
      String.raw`\_\_`,
      ".py:1-2",
    ]);
    assert.deepEqual(reads, []);
    assert.deepEqual(downloads, []);
    if (touch) await bare.tap();
    else await bare.press("Enter");
    const mark = p.locator("#file-preview-content [data-line-target]");
    await mark.waitFor();
    assert.equal(await mark.textContent(), "ine 4\nline 5\nlin");
    assert.deepEqual(reads, [file.searchParams.get("file")]);
    await p.locator("#file-preview-close").click();
    await bare.click({ button: "right" });
    const download = p.getByRole("menuitem", { name: "Download", exact: true });
    await download.waitFor();
    assert.deepEqual(downloads, []);
    await Promise.all([
      p.waitForRequest(
        (r) => r.url() === origin + ticket && r.method() === "GET",
      ),
      download.click(),
    ]);
    assert.deepEqual(downloads, [file.searchParams.get("file")]);
  } finally {
    await context.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const phone of [false, true]) await check(b, phone);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
