const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const thread = "00000000-0000-4000-8000-000000000001";
const cite = (path) => `:codex-file-citation{path="${path}" purpose="output"}`;
const filename = "notes/%20 [a] `2` <3> _x_ | 4?.md#L9:12-14";
const web = "https://example.invalid/sheets?tab=A%20B#section";
const answer = [
  `Read **${cite(filename)}** or ${cite(web)}.`,
  `*${cite("a*b*.txt")}* __${cite("a__b__x.sql")}__`,
  `- [ ] ${cite("task.md")}`,
  `Done!${cite("last.png")}`,
  `| Output |\n| --- |\n| ${cite("one|two.md")} |`,
  "```md\n" + cite("example.txt") + "\n```",
  `\`${cite("inline.txt")}\` and [${cite("label.md")}](./guide.md#L9-L11)`,
  `\\${cite("escaped.md")} and <!-- ${cite("comment.md")} -->`,
  cite("javascript:noop"),
  ':codex-file-citation{path="ongoing.md',
].join("\n\n");

async function verify(browser, touch) {
  const ctx = await browser.newContext({
    viewport: { width: touch ? 320 : 1360, height: 850 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    let peer;
    const reads = [],
      external = [],
      errors = [];
    await fixture([thread], ({ method, peer: socket, id }) => {
      if (method !== "thread/resume") return false;
      peer = socket;
      peer.send(
        JSON.stringify({
          id,
          result: {
            thread: {
              id: thread,
              name: "Artifact links",
              cwd: "/project",
              status: { type: "active", activeFlags: [] },
            },
            initialTurnsPage: {
              data: [
                {
                  id: "turn",
                  status: "inProgress",
                  items: [
                    {
                      id: "prompt",
                      type: "userMessage",
                      content: [{ type: "text", text: cite("user.md") }],
                    },
                    { id: "answer", type: "agentMessage", text: answer },
                  ],
                },
              ],
              nextCursor: null,
            },
          },
        }),
      );
      return true;
    })(ctx);
    await ctx.route("https://example.invalid/**", (route) => {
      external.push(route.request().url());
      return route.abort();
    });
    await ctx.route(origin + "/local-file/preview", (route) => {
      const request = route.request(),
        path = request.postDataJSON().path;
      reads.push(path);
      assert.equal(path, "/project/" + filename);
      assert.equal(request.headers().authorization, "Bearer test");
      return route.fulfill({
        json: {
          kind: "text",
          path,
          name: "report.md",
          size: 48,
          text: "# Document\n\n" + cite("inside-the-document.md"),
          truncated: false,
        },
      });
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(5500);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${origin}/?thread=${thread}#token=test`);
    const body = page.locator('[data-item-id="answer"] .rich');
    const file = body
        .getByRole("link", { name: filename, exact: true })
        .first(),
      url = body.getByRole("link", { name: web, exact: true });
    await file.waitFor();
    assert.equal(await file.evaluate((e) => e.parentNode.tagName), "STRONG");
    const route = new URL(await file.getAttribute("href"));
    assert.equal(route.searchParams.get("file"), "/project/" + filename);
    assert(!route.searchParams.has("line"));
    assert(!route.searchParams.has("anchor"));
    assert.equal(route.hash, "");
    assert.equal(await url.getAttribute("href"), web);
    assert.equal(await url.getAttribute("target"), "_blank");
    const table = body.getByRole("cell");
    assert.equal(await table.count(), 1);
    assert.equal(await table.getByRole("link").textContent(), "one|two.md");
    assert.equal(
      await body
        .getByRole("link", { name: "a*b*.txt", exact: true })
        .evaluate((e) => e.parentElement.tagName),
      "EM",
    );
    assert.equal(
      await body
        .getByRole("link", { name: "a__b__x.sql", exact: true })
        .evaluate((e) => e.parentElement.tagName),
      "STRONG",
    );
    await body
      .getByRole("checkbox", { name: "task.md", exact: true })
      .waitFor();
    assert.equal(await body.getByRole("link").count(), 8);
    assert.equal(
      await body.getByRole("button", { name: /show image/i }).count(),
      0,
    );
    await body.getByText("Done!last.png", { exact: true }).waitFor();
    assert.equal(await page.locator('[data-item-id="prompt"] a').count(), 0);
    const ordinary = new URL(
      await body
        .getByRole("link", { name: cite("label.md"), exact: true })
        .getAttribute("href"),
    );
    assert.equal(ordinary.searchParams.get("line"), "9");
    assert.equal(ordinary.searchParams.get("endLine"), "11");
    assert.deepEqual(reads, []);
    assert.deepEqual(external, []);
    peer.send(
      JSON.stringify({
        method: "item/agentMessage/delta",
        params: {
          threadId: thread,
          turnId: "turn",
          itemId: "answer",
          delta: '"}',
        },
      }),
    );
    await body.getByRole("link", { name: "ongoing.md", exact: true }).waitFor();
    const copy = await file.evaluate(async (link) => {
      const range = new Range();
      range.selectNode(link);
      const { selectionMarkdown } = await import("/copy-markdown.js");
      return selectionMarkdown(link.closest(".rich"), range);
    });
    assert(copy.includes("%2520"));
    assert(!copy.includes("token="));
    peer.send(
      JSON.stringify({
        method: "item/agentMessage/delta",
        params: {
          threadId: thread,
          turnId: "turn",
          itemId: "answer",
          delta: `\n\n${copy}`,
        },
      }),
    );
    await body
      .getByRole("link", { name: filename, exact: true })
      .nth(1)
      .waitFor();
    assert.equal(
      await body
        .getByRole("link", { name: filename, exact: true })
        .nth(1)
        .getAttribute("href"),
      route.href,
    );
    if (touch) await file.tap();
    else await file.click();
    await page
      .locator("#file-preview-content")
      .getByText(cite("inside-the-document.md"), { exact: true })
      .waitFor();
    assert.equal(await page.locator("#file-preview-content a").count(), 0);
    await page.locator("#file-preview-close").click();
    await file.click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Download", exact: true })
      .waitFor();
    assert.deepEqual(reads, ["/project/" + filename]);
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) await verify(browser, touch);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
