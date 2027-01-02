const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");
const { chromium, webkit } = require("playwright");
const { fixture } = require("./row-actions.browser.cjs");
const id = "00000000-0000-4000-8000-000000000009";
const cwd = "/sample/project";
const guide = `${cwd}/notes/guide.md`;
const data = `${cwd}/samples/counts & totals.csv`;
const outside = "/sample/reports/unchanged.md";
const folder = `${cwd}/notes`;
const plainMarkdown = `${folder}/prose.md`;
const truncatedFile = `${folder}/large.txt`;
const longFile = `${folder}/monthly.txt`;
const annualGuide = `${folder}/annual.md`;
const fieldsGuide = `${folder}/fields.md`;
const reportJson = `${folder}/report.json`;
const promptName = 'Meeting "Q4" 東京 #100%.txt';
const promptFile = `/sample/attachments/prompt-${"ab".repeat(32)}/${promptName}`;
const promptReference = "Attached file " + JSON.stringify(promptFile);
const windowsPrompt = String.raw`\\?\C:\writer\attachments\prompt-${"cd".repeat(32)}\bills.csv`;
const networkPrompt = String.raw`\\network\share\attachments\prompt-${"ab".repeat(32)}\bills.csv`;
const asInput = path => "Attached file " + JSON.stringify(path);
const reportLines = `${folder}/report.NDJSON`;
const firstSample = '  {"coast":-0, "coast":9.900e+12} \r\n';
const secondSample = '\t{"note":"coast coast"}\n';
const budgetedFiles = new Set([longFile, annualGuide, fieldsGuide]);
function longReport(intro, excerptEnd, remainder) {
  const paragraph = "The sample count varied across the region. ".repeat(32) + "\n\n";
  return intro.padEnd(131072 - excerptEnd.length, paragraph) + excerptEnd + remainder;
}
const texts = new Map([
  [promptFile, "Quarterly agenda and decisions"],
  [
    guide,
    "# Report guide\n\nCoast café\n----------\n\n  ### Checklist\n\n```md\n### Not a heading\n```\n\n" +
      "Review each region before comparing the figures. The second column gives this week's total for the region.\n\n".repeat(
        12,
      ) +
      "Compare [sample counts](../samples/counts%20%26%20totals.csv:2:1-3:7) with the [public guide](https://example.org/guide).\n\n" +
      "Forest\n------\n\n   ### Checklist\n\n" +
      "The appendix lists the same figures in alphabetical order.\n\n".repeat(
        20,
      ),
  ],
  [data, "region,count\nnorth,12\nsouth,8\nQuébec,4\n"],
  [plainMarkdown, "An introduction without headings.\n"],
  [longFile, "values\n".repeat(40000) + "final record\n"],
  [
    annualGuide,
    longReport(
      "# Annual summary\n\nSee the [archived totals](#archived-totals) and [field totals](fields.md#fields--totals).\n\n",
      "\n\n## Archived totals", " by region\n\n## Appendix\n\nRegional totals.\n",
    ),
  ],
  [fieldsGuide, longReport("# Regional fields\n\n", "\n\n## Fields | Totals\n--", "-|---\nArea | 12\n")],
  [reportLines, firstSample + "\r\n" + secondSample + firstSample + '"coast"'],
  [reportJson, '{"total":9007199254740993,"total":1.20e1000,"values":["total",{},[]]}'],
  [truncatedFile, "Complete first line\nPartial last line"],
  [outside, "Published\n**report**\n===\n\nThe recorded sample has **20 rows**.\n\n---"],
]);
const originalData = Buffer.from("\uFEFF" + texts.get(data), "utf16le").swap16();
const originalGuide = Buffer.from("\uFEFF" + texts.get(guide));
const turn = {
  id: "report",
  status: "completed",
  items: [
    {
      id: "prompt-file", type: "userMessage",
      content: [
        {type:"text", text:"Review these notes"},
        {type:"text", text:promptReference, text_elements:[]},
        {type:"text", text:promptReference, text_elements:[{byteRange:{start:0,end:8}}]},
        {type:"text", text:'Attached file "/sample/notes/guide.md"'},
        {type:"text", text:asInput(windowsPrompt)},
        {type:"text", text:asInput(networkPrompt)},
      ],
    },
    {
      id: "edit",
      type: "fileChange",
      status: "completed",
      changes: [
        {
          path: "notes/guide.md",
          kind: { type: "update" },
          diff: "@@ -1 +1 @@\n-Old title\n+Report guide\n",
        },
      ],
    },
    {
      id: "links",
      type: "agentMessage",
      phase: "final_answer",
      text: "Read the [report guide](notes/guide.md), browse the [notes directory](notes/), or open the [published report](file:///sample/reports/unchanged.md). The [public guide](https://example.org/guide) explains the [monthly figures](notes/monthly.txt:30000-30001). See the [annual summary](notes/annual.md#Annual-Summary) and its [appendix](notes/annual.md#appendix). Read the [coast section](notes/guide.md#coast-cafe\u0301).",
    },
  ],
};
async function serve(context, origin, tickets) {
  let connection;
  await fixture(
    [id],
    ({ peer, id: rid, method }) => {
      connection = peer;
      if (method !== "thread/resume") return false;
      peer.send(
        JSON.stringify({
          id: rid,
          result: {
            thread: {
              id,
              cwd,
              name: "Weekly report",
              status: { type: "idle" },
              canAcceptDirectInput: true,
            },
            initialTurnsPage: { data: [turn], nextCursor: null },
          },
        }),
      );
      return true;
    },
    origin,
  )(context);
  await context.route("**/local-file/**", async (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (req.method() === "GET") return route.continue();
    assert.equal(req.method(), "POST");
    assert.equal(req.headers().authorization, "Bearer test");
    const headers = await req.allHeaders();
    assert.equal(headers.origin, origin);
    assert.equal(headers.referer, `${origin}/`);
    const raw = req.postDataJSON().path;
    assert(!Object.hasOwn(req.postDataJSON(), "encoding"));
    assert(raw.startsWith("/sample/"));
    const target = path.posix.resolve(raw);
    const name = path.posix.basename(target),
      text = texts.get(target);
    const contents = target === data ? originalData : target === guide ? originalGuide : text;
    if (url.pathname === "/local-file/download") {
      const directory = target === folder,
        filename = directory ? "notes.tar" : name;
      const href = `/local-file/download/${randomBytes(32).toString("base64url")}`;
      tickets.set(href, {
        filename,
        body: directory ? "fixture archive bytes" : contents,
      });
      return route.fulfill({ json: { url: href, filename } });
    }
    assert.equal(url.pathname, "/local-file/preview");
    if (budgetedFiles.has(target)) {
      const limit = Number(headers["x-codex-preview-text-bytes"]);
      assert([131072, 262144, 524288, 1048576].includes(limit));
      return route.fulfill({ json: {
        path: target, name, kind: "text", size: text.length,
        textPreviewBytes: limit, maxTextPreviewBytes: 1048576,
        truncated: text.length > limit, text: text.slice(0, limit),
      } });
    }
    if (target === folder + "/archive") {
      const cursor = headers["x-codex-folder-page"];
      assert(["first", "nfYg", "pfYw"].includes(cursor));
      const filter = Buffer.from(headers["x-codex-folder-filter"], "base64url").toString();
      if (filter) {
        assert.equal(cursor, "first");
        assert.equal(filter, "雪");
        return route.fulfill({ json: {
          path: target, name, kind: "directory", size: null, truncated: false,
          entries: [{ name: "c雪", kind: "file" }],
          page: { offset: 0, total: 1, previous: null, next: null, filter },
        } });
      }
      const last = cursor === "nfYg";
      return route.fulfill({ json: {
        path: target, name, kind: "directory", size: null, truncated: true,
        entries: (last ? ["c"] : ["a", "b"]).map(name => ({ name, kind: "file" })),
        page: { offset: last ? 2 : 0, total: 3, filter, previous: last ? "pfYw" : null, next: last ? null : "nfYg" },
      } });
    }
    if (target === folder)
      return route.fulfill({
        json: {
          path: target,
          name,
          kind: "directory",
          size: null,
          truncated: false,
          entries: ["guide.md", "prose.md"].map((name) => ({
            name,
            kind: "file",
          })),
        },
      });
    if (name === "field.wav" || name === "invalid.wav") {
      assert.equal(headers["x-codex-preview-audio"], "wav");
      const wav = Buffer.concat([
        Buffer.from("UklGRiYAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQIAAAAAAA==", "base64").subarray(0, 44),
        Buffer.alloc(96000),
      ]);
      wav.writeUInt32LE(wav.length - 8, 4);
      wav.writeUInt32LE(wav.length - 44, 40);
      return route.fulfill({
        json: {
          path: target, name, kind: "audio", size: wav.length, truncated: false,
          dataUrl: name === "field.wav"
            ? "data:audio/wav;base64," + wav.toString("base64")
            : "https://example.invalid/invalid.wav",
        },
      });
    }
    if (text === undefined)
      return route.fulfill({
        status: 404,
        json: { error: "Sample file is unavailable." },
      });
    return route.fulfill({
      json: {
        path: target,
        name,
        kind: "text",
        size: target === truncatedFile ? 150000 : Buffer.byteLength(contents),
        ...(target === data && { encoding: "utf-16be" }),
        ...(target === guide && { utf8Bom: true }),
        truncated: target === truncatedFile,
        text,
      },
    });
  });
  return () => connection.send(JSON.stringify({ method: "account/updated", params: {} }));
}
const menuItem = (p, name) => p.getByRole("menuitem", { name, exact: true });
async function download(page, action, filename, content) {
  const [result] = await Promise.all([page.waitForEvent("download"), action()]);
  const platform = page.context().browser().browserType().name();
  const suggested = result.suggestedFilename();
  assert(
    suggested === filename ||
      (platform === "webkit" && suggested === filename.replaceAll(" ", "_")),
    suggested,
  );
  assert.deepEqual(await fs.readFile(await result.path()), Buffer.from(content));
  await result.delete();
}
async function verify(browser, width, capture = async () => {}) {
  const tickets = new Map();
  const server = http.createServer((req, res) => {
    const attachment = tickets.get(req.url);
    if (
      req.method !== "GET" ||
      !attachment ||
      req.headers["sec-fetch-site"] !== "same-origin"
    ) {
      res.writeHead(404).end();
      return;
    }
    tickets.delete(req.url);
    res
      .writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${attachment.filename}"; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`,
      })
      .end(attachment.body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const mobile = width < 700,
    ctx = await browser.newContext({
      viewport: { width, height: mobile ? 780 : 860 },
      isMobile: mobile,
      hasTouch: mobile,
      acceptDownloads: true,
    });
  try {
    const accountChanged = await serve(ctx, origin, tickets);
    const page = await ctx.newPage(),
      errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${origin}/?thread=${id}#token=test`);
    const transcript = page.locator('[data-item-id="links"]'),
      dialog = page.locator("#file-preview"),
      body = dialog.locator("#file-preview-content");
    const open = (node) => (mobile ? node.tap() : node.click());
    const prompt = page.locator('[data-item-id="prompt-file"] .user-content');
    const promptLink = prompt.getByRole("link", {name:`Open ${promptName}`, exact:true});
    await promptLink.waitFor({timeout:3000});
    assert.equal(await promptLink.textContent(), promptReference);
    assert.equal(await prompt.getByRole("link").count(), 2);
    const diskFile = prompt.getByRole("link", {name:"Open bills.csv"});
    assert.equal(new URL(await diskFile.getAttribute("href")).searchParams.get("file"),
      "C:/writer/attachments/prompt-" + "cd".repeat(32) + "/bills.csv");
    const savedText = turn.items[0].content.map(part => part.text).join("\n\n");
    assert.deepEqual(await prompt.evaluate(async root => {
      const {messageText} = await import("/copy-markdown.js");
      return ["plain","markdown"].map(format => messageText(root, format));
    }), [savedText,savedText]);
    const promptUrl = new URL(await promptLink.getAttribute("href"));
    assert.equal(promptUrl.searchParams.get("file"), promptFile);
    assert.equal(promptUrl.searchParams.get("thread"), id);
    const menu = page.locator("#file-preview-menu");
    const currentSize = page.viewportSize();
    async function resizeMenu(
      choice,
      size = {
        width: currentSize.width - 2,
        height: currentSize.height - 12,
      },
    ) {
      await choice.focus();
      await page.setViewportSize(size);
      await page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
      assert(await menu.isVisible());
      assert(await choice.evaluate((node) => node === document.activeElement));
      assert(
        await menu.evaluate((el) => {
          const rect = el.getBoundingClientRect(),
            view = visualViewport;
          return (
            rect.left >= view.offsetLeft + 3 &&
            rect.top >= view.offsetTop + 3 &&
            rect.right <= view.offsetLeft + view.width - 3 &&
            rect.bottom <= view.offsetTop + view.height - 3
          );
        }),
      );
    }
    const local = transcript.getByRole("link", {
      name: "report guide",
      exact: true,
    });
    const unchanged = transcript.getByRole("link", {
      name: "published report",
      exact: true,
    });
    await local.waitFor();
    assert.equal(await dialog.locator(":scope > *").count(), 0);
    assert.equal(await page.evaluate(() =>
      performance.getEntriesByType("resource").filter(entry => entry.name.endsWith("/file-preview.js")).length
    ), 0);
    const loadedViewer = page.waitForResponse(response => response.url().endsWith("/file-preview.js"));
    const viewerHeld = page.waitForRequest(request => request.url().endsWith("/file-preview.js"));
    const gate = Promise.withResolvers();
    await page.route("**/file-preview.js", async route => {
      await gate.promise;
      await route.fallback();
    });
    const publicLink = transcript.getByRole("link", { name: "public guide" });
    await publicLink.focus();
    assert.equal(await page.locator('link[rel="modulepreload"][href="/file-preview.js"]').count(), 0);
    if (mobile) {
      await open(local);
      await viewerHeld;
      await page.goBack();
    } else {
      await local.hover();
      await viewerHeld;
      await unchanged.hover();
      await local.press("Shift+F10");
      assert.equal(await page.locator('link[rel="modulepreload"][href="/file-preview.js"]').count(), 1);
      await local.press("Escape");
    }
    gate.resolve();
    await (await loadedViewer).finished();
    await page.evaluate(() => new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    ));
    assert.equal(await menu.isVisible(), false);
    assert.equal(await dialog.isVisible(), false);
    if (!mobile) {
      const rolledBack = await ctx.newPage();
      try {
        let documents = 0;
        await rolledBack.route("**/file-preview.js", route => route.fulfill({
          contentType: "text/javascript",
          body: `export function installFilePreview() {
            const panel = document.getElementById("file-preview");
            const heading = panel.querySelector("h2");
            if (!heading) throw new Error("Missing viewer controls");
            return { connect() {}, show() { panel.showModal(); } };
          }`,
        }));
        await rolledBack.route(origin + "/", route => {
          documents++;
          return route.fulfill({ contentType: "text/html", body: '<dialog id="file-preview"><h2>Saved file viewer</h2></dialog>' });
        });
        await rolledBack.goto(`${origin}/?thread=${id}#token=test`);
        await rolledBack.getByRole("link", { name: "report guide", exact: true }).press("Enter");
        await rolledBack.getByRole("heading", { name: "Saved file viewer" }).waitFor();
        assert.equal(documents, 1);
      } finally { await rolledBack.close(); }
    }

    for (const asset of mobile ? [] : ["module", "styles"]) {
      const retryPage = await ctx.newPage();
      try {
        let requests = 0, documents = 0;
        retryPage.on("domcontentloaded", () => documents++);
        const routePattern = asset === "module" ? "**/file-preview.js*" : origin + "/style.css?panel=viewer";
        await retryPage.route(routePattern, route => {
          if (++requests === 1)
            return asset === "module"
              ? route.fulfill({ contentType: "text/javascript", body: "export {" })
              : route.abort();
          return route.fallback();
        });
        await retryPage.goto(`${origin}/?thread=${id}#token=test`);
        const link = retryPage.getByRole("link", { name: "report guide", exact: true });
        await link.waitFor();
        assert.equal(requests, 0);
        await link.press("Enter");
        await retryPage.locator("#notice:not([hidden])").waitFor();
        assert.equal(await retryPage.locator("#file-preview").isVisible(), false);
        await link.press("Enter");
        await retryPage.getByRole("heading", { name: "Report guide", exact: true })
          .waitFor({ timeout: 8000 });
        assert.equal(await retryPage.locator("#file-preview").evaluate(el => getComputedStyle(el).display), "flex");
        assert.equal(requests, 2);
        assert.equal(documents, 1);
      } finally {
        await retryPage.close();
      }
    }

    const budgets = [];
    const recordBudget = (request) => {
      if (request.url().endsWith("/local-file/preview") && budgetedFiles.has(request.postDataJSON()?.path))
        budgets.push(Number(request.headers()["x-codex-preview-text-bytes"]));
    };
    page.on("request", recordBudget);
    await open(transcript.getByRole("link", { name: "monthly figures" }));
    const monthlyRange = body.locator('[data-line-target="30000"]');
    await monthlyRange.waitFor();
    assert.equal(await monthlyRange.textContent(), "values\nvalues");
    assert.deepEqual(budgets, [131072, 1048576]);
    await page.goBack();
    await dialog.waitFor({ state: "hidden" });
    await open(promptLink);
    await body.getByText("Quarterly agenda and decisions", {exact:true}).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("file"), promptFile);
    await page.goBack();
    await dialog.waitFor({state:"hidden"});
    budgets.length = 0;
    await open(transcript.getByRole("link", { name: "annual summary" }));
    await body.getByRole("heading", { name: "Annual summary" }).waitFor();
    const summaryUrl = page.url();
    assert(!new URL(summaryUrl).searchParams.has("previewBytes"));
    assert.deepEqual(budgets, [131072]);
    await open(body.getByRole("link", { name: "archived totals" }));
    const appendix = body.getByRole("heading", { name: "Appendix", exact: true });
    await appendix.waitFor();
    const missingHeading = dialog.locator("#file-preview-notice").filter({ hasText: "No heading in this file matches the link." });
    await missingHeading.waitFor();
    assert.deepEqual(budgets, [131072, 1048576]);
    await page.goBack();
    await page.waitForURL(summaryUrl);
    await appendix.waitFor({ state: "hidden" });
    budgets.length = 0;
    await open(body.getByRole("link", { name: "field totals" }));
    await body.getByRole("columnheader", { name: "Totals", exact: true }).waitFor();
    await missingHeading.waitFor();
    assert.deepEqual(budgets, [131072, 1048576]);
    await page.goBack();
    await page.waitForURL(summaryUrl);
    await body.getByRole("heading", { name: "Annual summary" }).waitFor();
    await page.goBack();
    await dialog.waitFor({ state: "hidden" });
    budgets.length = 0;
    await open(transcript.getByRole("link", { name: "appendix" }));
    await appendix.waitFor();
    assert.equal(new URL(page.url()).searchParams.get("previewBytes"), "1048576");
    assert.deepEqual(budgets, [131072, 1048576]);
    assert(await appendix.evaluate((node) => {
      const pane = node.closest("#file-preview-content");
      const rect = node.getBoundingClientRect(), bounds = pane.getBoundingClientRect();
      return pane.scrollTop > 0 && rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1;
    }));
    page.off("request", recordBudget);
    await page.goBack();
    await dialog.waitFor({ state: "hidden" });
    await open(transcript.getByRole("link", { name: "coast section" }));
    await body.getByRole("heading", { name: "Coast café", exact: true }).waitFor();
    await open(dialog.getByRole("button", { name: /Go to line.*heading/ }));
    assert.equal(await dialog.getByRole("combobox", { name: "Heading" }).inputValue(), "coast-café");
    await open(dialog.getByRole("button", { name: "Cancel", exact: true }));
    await page.goBack();
    await dialog.waitFor({ state: "hidden" });
    const internal = new URL(await local.getAttribute("href"), origin);
    assert.equal(internal.origin, origin);
    assert.equal(internal.searchParams.get("file"), guide);
    assert.equal(internal.searchParams.get("thread"), id);
    assert.equal(internal.hash, "");
    assert.equal(
      await transcript
        .getByRole("link", { name: "public guide" })
        .getAttribute("href"),
      "https://example.org/guide",
    );
    await local.press("Shift+F10");
    const pendingCopy = await menuItem(page, "Copy preview link").elementHandle();
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (value) => { window.copiedPath = value; } },
    }));
    accountChanged();
    await page.locator("#file-preview-menu").waitFor({ state: "hidden" });
    await pendingCopy.evaluate((button) => button.click());
    assert.equal(await page.evaluate(() => window.copiedPath), undefined);
    await page.locator("#message").fill("Keep my review notes.");
    if (!mobile) {
      const summary = page.locator('[data-item-id="edit"] summary');
      const fileLink = summary.getByRole("link", {
        name: "notes/guide.md",
        exact: true,
      });
      const reviewLink = summary.getByRole("link", {
        name: "View changes for notes/guide.md",
        exact: true,
      });
      if (!(await fileLink.isVisible()))
        await page.locator("#messages .activity-group > summary").click();
      await fileLink.click({ button: "right" });
      await menuItem(page, "Open preview").waitFor();
      await menuItem(page, "Download").waitFor();
      await page.keyboard.press("Escape");
      assert(
        await fileLink.evaluate((link) => document.activeElement === link),
      );
      await fileLink.click();
      await body
        .getByRole("heading", { name: "Report guide", exact: true })
        .waitFor();
      await dialog.locator("#file-preview-close").click();
      await dialog.waitFor({ state: "hidden" });
      await reviewLink.click();
      const diff = page.locator("#diff-panel");
      await diff
        .getByRole("heading", { name: "notes/guide.md", exact: true })
        .waitFor();
      assert.equal(new URL(page.url()).searchParams.get("turn"), turn.id);
      await diff.getByRole("button", { name: "Close", exact: true }).click();
      await diff.waitFor({ state: "hidden" });
      for (const gesture of [
        { modifiers: ["ControlOrMeta"] },
        { button: "middle" },
      ]) {
        const [tab] = await Promise.all([
          ctx.waitForEvent("page"),
          unchanged.click(gesture),
        ]);
        await tab
          .locator("#file-preview-content")
          .getByRole("heading", { name: "Published report" })
          .waitFor();
        assert.equal(new URL(tab.url()).searchParams.get("file"), outside);
        await tab.close();
        assert(!(await dialog.isVisible()));
      }
      await local.click({ button: "right" });
      await menuItem(page, "Open preview").waitFor();
      await menuItem(page, "Download").waitFor();
      await menuItem(page, "Copy path").waitFor();
      await resizeMenu(menuItem(page, "Download"));
      await download(
        page,
        () => page.keyboard.press("Enter"),
        "guide.md",
        originalGuide,
      );
      await page.setViewportSize(currentSize);
      await local.evaluate((el) => {
        const range = new Range();
        range.selectNodeContents(el);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      });
      await local.click({ button: "right" });
      const selection = page.locator("#selection-menu");
      for (const name of [
        "Copy raw text",
        "Copy Markdown",
        "Open preview",
        "Download",
      ])
        await selection.getByRole("menuitem", { name, exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await page.evaluate(() => getSelection().removeAllRanges());
      await local.focus();
      await page.keyboard.press("Shift+F10");
      await menuItem(page, "Open preview").focus();
      await page.keyboard.press("Enter");
    } else await open(local);
    const heading = body.getByRole("heading", {
      name: "Report guide",
      exact: true,
    });
    await heading.waitFor();
    await capture(page, "markdown");
    const goTo = dialog.getByRole("button", {
      name: "Go to line or heading",
      exact: true,
    });
    assert(
      await goTo.isVisible(),
      "A rendered Markdown file should offer heading navigation",
    );
    const picker = dialog.getByRole("combobox", {
      name: "Heading",
      exact: true,
    });
    const filter = dialog.getByRole("textbox", { name: "Filter headings" });
    const line = dialog.getByLabel("Line or range", { exact: true });
    const openGo = () => (mobile ? goTo.tap() : goTo.press("Enter"));
    const originalUrl = page.url();
    const headingReads = [];
    const observeRead = (req) => {
      if (new URL(req.url()).pathname === "/local-file/preview")
        headingReads.push(req.url());
    };
    page.on("request", observeRead);
    await openGo();
    await open(dialog.getByRole("button", { name: "Line", exact: true }));
    assert((await line.isVisible()) && (await picker.isHidden()));
    await open(dialog.getByRole("button", { name: "Headings", exact: true }));
    const choices = await picker.locator("option").allTextContents();
    assert.equal(choices.filter((s) => s.includes("Checklist")).length, 2);
    assert(choices.some((s) => s.includes("Coast") && s.includes("Checklist")));
    assert(!choices.some((s) => s.includes("Not a heading")));
    const forest = choices.find(
      (s) => s.includes("Forest") && s.includes("Checklist"),
    );
    assert(forest);
    assert(
      forest.startsWith("Checklist") &&
        forest.indexOf("Forest") < forest.indexOf("Report guide"),
    );
    await filter.fill("oReSt");
    assert.equal(await picker.locator("option").count(), 3);
    assert.equal(await picker.inputValue(), "forest");
    for (const [query, anchor] of [
      ["  GuiDe   fore   CHECK  ", "checklist-1"],
      ["check CAFE\u0301", "checklist"],
    ]) {
      await filter.fill(query);
      assert.equal(await picker.locator("option").count(), 2);
      assert.equal(await picker.inputValue(), anchor);
    }
    await filter.fill("coast forest");
    assert.equal(await picker.locator("option").textContent(), "No matching headings");
    assert(await dialog.getByRole("button", { name: "Go", exact: true }).isDisabled());
    await filter.fill("   ");
    assert.deepEqual(await picker.locator("option").allTextContents(), choices);
    await picker.selectOption({ label: forest });
    await capture(page, "headings");
    await open(dialog.getByRole("button", { name: "Cancel", exact: true }));
    assert.equal(page.url(), originalUrl);
    assert(await goTo.evaluate((node) => node === document.activeElement));
    await openGo();
    await filter.fill("check");
    const go = dialog.getByRole("button", { name: "Go", exact: true });
    assert.equal(await picker.inputValue(), "checklist");
    await filter.press("ArrowDown");
    assert.equal(await picker.inputValue(), "checklist-1");
    assert(await filter.evaluate((node) => node === document.activeElement));
    assert.equal(await dialog.locator("#file-preview-heading-status").textContent(), forest);
    await filter.press("ArrowUp");
    assert.equal(await picker.inputValue(), "checklist");
    await filter.press("ArrowDown");
    await filter.fill("  CHECK   ");
    assert.equal(await picker.inputValue(), "checklist-1");
    await filter.fill("coast check");
    assert.equal(await picker.inputValue(), "checklist");
    await filter.fill(" ");
    assert.equal(await picker.inputValue(), "");
    assert(await go.isDisabled());
    await filter.fill("forest check");
    const originalHeading = await heading.elementHandle();
    if (mobile) await go.tap();
    else await filter.press("Enter");
    await page.waitForURL(
      (url) => url.searchParams.get("anchor") === "checklist-1",
    );
    const targetHeading = body
      .getByRole("heading", { name: "Checklist", exact: true })
      .nth(1);
    assert(await originalHeading.evaluate(node => node.isConnected));
    assert(
      await targetHeading.evaluate((node) => {
        const r = node.getBoundingClientRect(),
          pane = node.closest("#file-preview-content").getBoundingClientRect();
        return r.top >= pane.top - 1 && r.bottom <= pane.bottom + 1;
      }),
    );
    assert.equal(
      await dialog
        .locator("#file-preview-rendered")
        .getAttribute("aria-pressed"),
      "true",
    );
    const copyPreview = dialog.getByRole("group", { name: "File actions" })
      .getByRole("button", { name: "Copy preview link", exact: true });
    const downloadFile = dialog.getByRole("button", { name: "Download file", exact: true });
    assert.equal(await downloadFile.locator("svg").isVisible(), mobile);
    assert.equal(await downloadFile.locator("span").isVisible(), !mobile);
    if (mobile) {
      const find = dialog.getByRole("button", { name: "Find in file", exact: true });
      const findBox = await find.boundingBox();
      const downloadBox = await downloadFile.boundingBox();
      assert.equal(downloadBox.y, findBox.y);
      assert(downloadBox.width >= 44 && downloadBox.height >= 44);
      await find.press("Tab");
      assert(await downloadFile.evaluate((node) => node.matches(":focus")));
    }
    await open(copyPreview);
    const headingLink = new URL(await page.evaluate(() => window.copiedPath));
    assert.deepEqual(Object.fromEntries(headingLink.searchParams), {
      view: "file", thread: id, file: guide, anchor: "checklist-1",
    });
    assert.equal(headingLink.hash, "");
    await page.goBack();
    await page.waitForURL(originalUrl);
    assert(await originalHeading.evaluate(node => node.isConnected));
    page.off("request", observeRead);
    assert.deepEqual(headingReads, []);
    for (const shortcut of ["Control+g", "Meta+g"]) {
      await goTo.press(shortcut);
      await line.waitFor();
      assert(await line.evaluate((node) => node === document.activeElement));
      await line.press("Escape");
    }
    const bounds = await dialog.boundingBox();
    assert(
      Math.abs(bounds.x) < 1 &&
        Math.abs(bounds.y) < 1 &&
        Math.abs(bounds.width - width) <= 1 &&
        Math.abs(bounds.height - page.viewportSize().height) <= 1,
    );
    assert.equal(await page.locator("#diff-panel").isVisible(), false);
    const crosslink = body.getByRole("link", {
      name: "sample counts",
      exact: true,
    });
    const address = new URL(await crosslink.getAttribute("href"), origin);
    assert.equal(path.posix.resolve(address.searchParams.get("file")), data);
    assert.equal(address.searchParams.get("line"), "2");
    assert.equal(address.searchParams.get("column"), "1");
    assert.equal(address.searchParams.get("endLine"), "3");
    assert.equal(address.searchParams.get("endColumn"), "7");
    assert.equal(
      await body
        .getByRole("link", { name: "public guide" })
        .getAttribute("href"),
      "https://example.org/guide",
    );
    if (mobile) {
      await crosslink.evaluate((link) => {
        const pane = document.getElementById("file-preview-content");
        pane.scrollTop +=
          link.getBoundingClientRect().top -
          pane.getBoundingClientRect().top -
          110;
      });
    }
    await crosslink.press("Shift+F10");
    const copyChoice = menuItem(page, "Copy path");
    await resizeMenu(
      copyChoice,
      mobile ? { width: 700, height: 425 } : undefined,
    );
    await page.evaluate(() =>
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (path) => {
            window.copiedPath = path;
          },
        },
      }),
    );
    await page.keyboard.press("Enter");
    assert.equal(
      await page.evaluate(() => window.copiedPath),
      address.searchParams.get("file"),
    );
    await page.setViewportSize(currentSize);
    await crosslink.press("ContextMenu");
    await open(menuItem(page, "Copy preview link"));
    const copiedLink = new URL(await page.evaluate(() => window.copiedPath));
    assert.deepEqual(Object.fromEntries(copiedLink.searchParams), {
      view: "file", thread: id, file: data, line: "2", column: "1", endLine: "3", endColumn: "7",
    });
    assert.equal(copiedLink.origin, origin);
    assert.equal(copiedLink.hash, "");
    const alreadySignedIn = await ctx.newPage();
    await alreadySignedIn.addInitScript(() => {
      sessionStorage.setItem("codex-web-token", "test");
    });
    await alreadySignedIn.goto(copiedLink.href);
    await alreadySignedIn.locator("[data-line-target]").filter({hasText: "north,12"}).waitFor();
    await alreadySignedIn.close();
    await crosslink.press("ContextMenu");
    const stale = await copyChoice.elementHandle();
    await crosslink.evaluate((link) => {
      const original = link.href;
      const changed = new URL(original);
      changed.searchParams.set("line", "1");
      link.href = changed;
      window.copiedPath = null;
      document.querySelector('#file-preview-menu [data-action="copy"]').click();
      link.href = original;
    });
    assert.equal(await page.evaluate(() => window.copiedPath), null);
    await crosslink.press("ContextMenu");
    await page.evaluate(() => {
      window.copiedPath = null;
      document.getElementById("file-preview-source").click();
    });
    await body
      .getByText(/\[sample counts\]/)
      .first()
      .waitFor();
    await stale.evaluate((node) => node.click());
    assert.equal(await page.evaluate(() => window.copiedPath), null);
    assert(await menu.isHidden());
    await open(dialog.locator("#file-preview-rendered"));
    await heading.waitFor();
    await crosslink.press("Shift+F10");
    await open(menuItem(page, "Open preview"));
    await body
      .getByText(/north,12/)
      .first()
      .waitFor();
    const target = body.locator("[data-line-target]").first();
    assert(
      await dialog
        .getByRole("button", { name: "Go to line", exact: true })
        .isVisible(),
    );
    assert(await target.isVisible());
    assert.equal(await target.textContent(), "north,12\nsouth,8");
    const metadata = await dialog.locator("#file-preview-meta").innerText();
    assert(metadata.includes("Location 2:1–3:7"));
    assert(metadata.includes("UTF-16BE"));
    assert(metadata.includes(`${originalData.length} bytes`));
    await capture(page, "source");
    const copyPath = dialog.getByRole("button", {
      name: "Copy path",
      exact: true,
    });
    await page.evaluate(() =>
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: undefined,
      }),
    );
    await page.evaluate(() => {
      const url = new URL(location.href);
      url.searchParams.set("unrelated", "fixture-parameter");
      history.replaceState(history.state, "", url);
    });
    await open(copyPreview);
    const manual = page.getByRole("dialog", { name: "Clipboard unavailable" });
    const manualLink = manual.getByRole("textbox", { name: "Copy this preview link" });
    assert.equal(await manualLink.inputValue(), copiedLink.href);
    await open(manual.getByRole("button", { name: "Close" }));
    await open(copyPath);
    const field = manual.getByRole("textbox", { name: "Copy this path" });
    await field.waitFor();
    assert.deepEqual(
      await field.evaluate((n) => [n.value, n.selectionStart, n.selectionEnd]),
      [data, 0, data.length],
    );
    await open(manual.getByRole("button", { name: "Close" }));
    assert(await target.isVisible());
    await download(
      page,
      () => open(downloadFile),
      "counts & totals.csv",
      originalData,
    );
    await page.goBack();
    await heading.waitFor();
    await page.goBack();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(
      await page.locator("#message").inputValue(),
      "Keep my review notes.",
    );
    await open(unchanged);
    await body.getByRole("heading", { name: "Published report" }).waitFor();
    assert.equal(await body.locator("[data-markdown-level]").getAttribute("data-markdown-level"), "1");
    assert.equal(await body.locator("hr").count(), 1);
    assert.equal(new URL(page.url()).searchParams.get("file"), outside);
    await open(dialog.locator("#file-preview-close"));
    await dialog.waitFor({ state: "hidden" });
    await open(transcript.getByRole("link", { name: "notes directory" }));
    const entry = body.getByRole("link", { name: /^guide\.md\b/ });
    await entry.waitFor();
    await capture(page, "directory");
    await open(body.getByRole("link", { name: /^prose\.md\b/ }));
    await body.getByText("An introduction without headings.").waitFor();
    const lineOnly = dialog.getByRole("button", {
      name: "Go to line",
      exact: true,
    });
    await open(lineOnly);
    assert((await line.isVisible()) && (await picker.isHidden()));
    await line.press("Escape");
    await page.goBack();
    await entry.waitFor();
    assert.equal(
      new URL(await entry.getAttribute("href"), origin).searchParams.get(
        "file",
      ),
      guide,
    );
    await download(
      page,
      () => open(dialog.getByRole("button", { name: "Download folder", exact: true })),
      "notes.tar",
      "fixture archive bytes",
    );
    await open(entry);
    await heading.waitFor();
    await page.evaluate(() =>
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (value) => {
            window.copiedPath = value;
          },
        },
      }),
    );
    await open(copyPath);
    await dialog.getByText("Path copied", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.copiedPath), guide);
    if (!mobile) {
      const [child] = await Promise.all([
        ctx.waitForEvent("page"),
        dialog.getByRole("button", { name: "Pop out", exact: true }).click(),
      ]);
      await child
        .locator("#file-preview-content")
        .getByRole("heading", { name: "Report guide" })
        .waitFor();
      assert.equal(new URL(child.url()).searchParams.get("view"), "file");
      await child.close();
      await heading.waitFor();
    }
    const detached = await ctx.newPage();
    let combinedStyles = 0;
    detached.on("request", request => {
      if (request.url() === origin + "/style.css?panel=viewer") combinedStyles++;
    });
    await detached.addInitScript(() => {
      window.detachedRequests = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (frame) {
        window.detachedRequests.push(JSON.parse(frame).method);
        return send.call(this, frame);
      };
    });
    const url = new URL("/", origin);
    url.searchParams.set("view", "file");
    url.searchParams.set("file", folder);
    url.hash = "token=test";
    const archive = new URL(url);
    archive.searchParams.set("file", folder + "/archive");
    await detached.goto(archive.href);
    const firstPage = detached.getByRole("link", { name: "Next page" });
    await open(firstPage);
    await detached.locator("#file-preview-meta").filter({ hasText: "Entry 3 of 3" }).waitFor();
    assert.equal(new URL(detached.url()).searchParams.get("folderPage"), "nfYg");
    assert(!(await firstPage.isVisible()));
    const lastEntry = detached.locator(".preview-entries a");
    assert.equal(new URL(await lastEntry.getAttribute("href")).searchParams.has("folderPage"), false);
    await detached.reload();
    await detached.getByRole("button", { name: "Find on this page", exact: true }).waitFor();
    await open(detached.getByRole("link", { name: "Previous page" }));
    await detached.locator("#file-preview-meta").filter({ hasText: "Entries 1–2 of 3" }).waitFor();
    await detached.goBack();
    await detached.locator("#file-preview-meta").filter({ hasText: "Entry 3 of 3" }).waitFor();
    const folderFilter = detached.getByRole("searchbox", { name: "Filter folder names" });
    await folderFilter.fill("雪");
    await folderFilter.press("Enter");
    await detached.locator(".preview-entries bdi").filter({ hasText: "c雪" }).waitFor();
    assert(!new URL(detached.url()).searchParams.has("folderPage"));
    assert.equal(new URL(detached.url()).searchParams.get("folderFilter"), "雪");
    assert(!new URL(await detached.locator(".preview-entries a").getAttribute("href")).searchParams.has("folderFilter"));
    await detached.reload();
    await folderFilter.waitFor();
    assert.equal(await folderFilter.inputValue(), "雪");
    await open(detached.getByRole("link", { name: "Clear filter" }));
    await detached.locator("#file-preview-meta").filter({ hasText: "Entries 1–2 of 3" }).waitFor();
    assert(!new URL(detached.url()).searchParams.has("folderFilter"));
    const legacy = new URL(url);
    legacy.searchParams.set("folderFilter", "雪");
    await detached.goto(legacy.href);
    await detached.locator("#file-preview-notice").filter({ hasText: "Showing unfiltered entries" }).waitFor();
    assert(await folderFilter.isDisabled());
    await open(detached.getByRole("link", { name: "Clear filter" }));
    await detached.locator(".preview-entries bdi").filter({ hasText: "guide.md" }).waitFor();
    assert(await folderFilter.isHidden());
    await detached.goto(url.href);
    const preview = detached.locator("#file-preview-content");
    const guideEntry = preview.getByRole("link", { name: /guide\.md/ });
    const guideHeading = preview.getByRole("heading", { name: "Report guide" });
    await open(guideEntry);
    await guideHeading.waitFor();
    await detached.goBack();
    await guideEntry.waitFor();
    assert.equal(new URL(detached.url()).searchParams.get("file"), folder);
    await detached.goForward();
    await guideHeading.waitFor();
    assert.equal(new URL(detached.url()).searchParams.get("file"), guide);
    assert(!new URL(detached.url()).searchParams.has("thread"));
    assert.equal(combinedStyles, 0);
    await detached.route(origin + "/file-preview.css", async route => {
      await new Promise(resolve => setTimeout(resolve, 240));
      const css = await fs.readFile(path.join(__dirname, "../../src/agents_web/file-preview.css"));
      await route.fulfill({ contentType: "text/css", body: css });
    }, { times: 1 });
    await detached.goto(detached.url());
    await guideHeading.waitFor();
    assert.equal(combinedStyles, 0);
    for (const [i, fail] of [route => route.fulfill({ status: 410 }), route => route.abort("failed")].entries()) {
      await detached.route(origin + "/file-preview.css", fail, { times: 1 });
      await detached.goto(detached.url());
      await guideHeading.waitFor({ timeout: 8000 });
      assert.equal(combinedStyles, i + 1);
    }
    assert.equal(await detached.locator("#file-preview").evaluate(el => getComputedStyle(el).display), "flex");
    const preferenceReads = () =>
      window.detachedRequests.filter((m) => m === "web/preferences/get").length;
    const initialReads = await detached.evaluate(preferenceReads);
    assert(initialReads > 0);
    await detached.bringToFront();
    await detached.waitForFunction(
      () => document.visibilityState === "visible",
    );
    await detached.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    await detached.waitForFunction(
      (before) =>
        window.detachedRequests.filter((m) => m === "web/preferences/get")
          .length > before,
      initialReads,
    );
    const allowed = [
      "initialize",
      "initialized",
      "web/preferences/get",
      "web/catalogViews/owner",
      "web/filePreview/watch",
      "web/filePreview/unwatch",
    ];
    assert.deepEqual(
      await detached.evaluate(
        (allowed) =>
          window.detachedRequests.filter((m) => !allowed.includes(m)),
        allowed,
      ),
      [],
    );
    url.searchParams.set("thread", id);
    url.searchParams.set("file", guide);
    await detached.goto(url.href);
    await guideHeading.waitFor();
    await detached.waitForFunction(() =>
      window.detachedRequests.includes("thread/resume"),
    );
    await detached.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    await detached.waitForFunction(
      () =>
        window.detachedRequests.filter(
          (method) => method === "web/preferences/get",
        ).length >= 2,
    );
    assert.deepEqual(
      await detached.evaluate(
        (allowed) =>
          window.detachedRequests.filter((m) => !allowed.includes(m)),
        [...allowed, "thread/resume"],
      ),
      [],
    );
    const firstLine = originalGuide.toString().split("\n")[0];
    url.searchParams.set("file", guide);
    url.searchParams.set("line", "1");
    url.searchParams.set("lineHash", createHash("sha256").update(firstLine).digest("hex"));
    await detached.goto(url.href);
    const marked = preview.locator("[data-line-target]");
    await marked.waitFor();
    assert.equal(await marked.textContent(), firstLine);
    await open(detached.locator("#file-preview-rendered"));
    await guideHeading.waitFor();
    await detached.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (value) => { window.copiedSourceLink = value; } },
    }));
    const selectSource = async (start, end) => {
      await preview.locator(".preview-source").evaluate((pre, [start, end]) => {
        window.copiedSourceLink = null;
        const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
        const nodes = [];
        while (walker.nextNode()) nodes.push(walker.currentNode);
        const point = (offset) => {
          for (const text of nodes) {
            if (offset <= text.length) return [text, offset];
            offset -= text.length;
          }
          throw new Error("Selection is outside the source.");
        };
        getSelection().setBaseAndExtent(...point(start), ...point(end));
      }, [start, end]);
    };
    const share = detached.getByRole("button", { name: "Copy preview link", exact: true });
    const copySourceLink = async () => {
      await detached.evaluate(() => { window.copiedSourceLink = null; });
      await open(share);
      await detached.waitForFunction(() => window.copiedSourceLink);
      return new URL(await detached.evaluate(() => window.copiedSourceLink));
    };
    const copySelected = async (start, end) => {
      await selectSource(start, end);
      return copySourceLink();
    };
    // A selection made in an existing Git line link keeps its physical-file requirement.
    await detached.reload();
    await marked.waitFor();
    const strict = await copySelected(2, 5);
    assert.equal(strict.searchParams.get("lineHash"), url.searchParams.get("lineHash"));
    assert.equal(strict.searchParams.has("sourceLines"), false);

    url.searchParams.delete("lineHash");
    await detached.goto(url.href);
    await marked.waitFor();
    const first = await copySelected(1, 3);
    assert.equal(first.searchParams.get("sourceLines"), "1." + strict.searchParams.get("lineHash"));
    assert.equal(first.searchParams.has("lineHash"), false);
    assert.equal(first.hash, "");
    await detached.goto(first.href);
    await marked.waitFor();
    assert.equal(await marked.textContent(), firstLine);

    url.searchParams.set("file", data);
    await detached.goto(url.href);
    await marked.waitFor();
    const csv = texts.get(data);
    const picked = await copySelected(csv.indexOf("Québec"), csv.indexOf("orth"));
    assert.equal(picked.searchParams.has("line"), false);
    assert.equal(picked.searchParams.has("endLine"), false);
    assert.equal(picked.searchParams.get("sourceLines"),
      "2-3." + createHash("sha256").update("north,12\nsouth,8").digest("hex"));
    await detached.goto(picked.href);
    await marked.waitFor();
    assert.equal(await marked.textContent(), "north,12\nsouth,8");
    await open(detached.getByRole("button", { name: "Find in file", exact: true }));
    const query = detached.getByRole("textbox", { name: "Find in file", exact: true });
    await query.fill("th,");
    await query.press("Enter");
    await detached.evaluate(() => {
      window.copiedPrefixLengths = [];
      const stringify = Range.prototype.toString;
      Range.prototype.toString = function () {
        const text = stringify.call(this);
        if (this.startContainer.matches?.("pre.preview-source")) window.copiedPrefixLengths.push(text.length);
        return text;
      };
    });
    const matchLink = await copySourceLink();
    assert.deepEqual(await detached.evaluate(() => window.copiedPrefixLengths), []);
    assert.equal(matchLink.searchParams.get("sourceLines"), "3." + createHash("sha256").update("south,8").digest("hex"));
    const selectedLink = await copySelected(csv.indexOf("north"), csv.indexOf("south") - 1);
    assert.equal(selectedLink.searchParams.get("sourceLines"), "2." + createHash("sha256").update("north,12").digest("hex"));
    await detached.goto(matchLink.href);
    await marked.waitFor();
    assert.equal(await marked.textContent(), "south,8");
    const offlineReads = [];
    const previewRoute = "**/local-file/preview";
    await detached.route(previewRoute, (route) => {
      offlineReads.push(route.request().postDataJSON());
      return route.fulfill({ status: 503, json: { error: "File host is offline." } });
    });
    await open(detached.locator("#file-preview-goto"));
    await detached.locator("#file-preview-line-input").fill("4:3");
    await detached.locator("#file-preview-line-input").press("Enter");
    const point = preview.locator('[data-line-target="4"]');
    await point.waitFor();
    assert.equal(await point.textContent(), "é");
    assert.equal(new URL(detached.url()).searchParams.get("column"), "3");
    assert.deepEqual(offlineReads, []);
    picked.searchParams.set("lineHash", "invalid");
    await detached.evaluate((href) => {
      history.pushState(history.state, "", href);
      dispatchEvent(new PopStateEvent("popstate"));
    }, picked.href);
    await detached.getByRole("alert").filter({ hasText: "File host is offline." }).waitFor();
    assert.deepEqual(offlineReads, [{ path: data, regularFile: true }]);
    await detached.unroute(previewRoute);
    const request = detached.waitForRequest((r) => r.url().endsWith("/local-file/preview"));
    await detached.reload();
    assert.equal((await request).postDataJSON().regularFile, true);
    await detached.locator("#file-preview-notice").filter({ hasText: /could not verify the selected lines/i }).waitFor();
    await open(share);
    await detached.waitForFunction(() => window.copiedSourceLink);
    const malformed = new URL(await detached.evaluate(() => window.copiedSourceLink));
    assert.equal(malformed.searchParams.get("lineHash"), "");
    assert.equal(malformed.searchParams.has("line"), false);
    const reopened = detached.waitForRequest((r) => r.url().endsWith("/local-file/preview"));
    await detached.goto(malformed.href);
    assert.equal((await reopened).postDataJSON().regularFile, true);
    url.searchParams.set("file", truncatedFile);
    url.searchParams.set("endLine", "3");
    await detached.goto(url.href);
    const truncatedNotice = detached.locator("#file-preview-notice").filter({ hasText: /Download the file/ });
    await truncatedNotice.filter({ hasText: "Line 3 is outside this preview." }).waitFor();
    assert(!new URL(detached.url()).searchParams.has("previewBytes"));
    await selectSource(24, 26);
    await open(share);
    await detached.getByRole("alert").filter({ hasText: /incomplete preview line/ }).waitFor();
    assert(await truncatedNotice.isVisible());
    assert.equal(await detached.evaluate(() => window.copiedSourceLink), null);
    const valid = await copySelected(1, 5);
    assert.equal(valid.searchParams.get("sourceLines"), "1." + createHash("sha256").update("Complete first line").digest("hex"));
    assert(await detached.locator("#file-preview-problem").isHidden());
    assert(await truncatedNotice.isVisible());
    await open(detached.getByRole("button", { name: "Find in file", exact: true }));
    const partialLines = detached.getByRole("button", { name: "Download matching lines in preview", exact: true });
    await query.fill("line");
    await download(detached, () => open(partialLines), "large.txt-preview-matches.txt", "Complete first line\n");
    await query.fill("Partial");
    assert(await partialLines.isDisabled());
    assert(await detached.getByRole("button", { name: "Next match", exact: true }).isEnabled());
    await detached.evaluate(() => { window.copiedSourceLink = null; });
    await open(share);
    await detached.getByRole("alert").filter({ hasText: "The matching line is incomplete" }).waitFor();
    assert.equal(await detached.evaluate(() => window.copiedSourceLink), null);
    const longUrl = new URL("/", origin);
    longUrl.search = new URLSearchParams({ view: "file", file: longFile, line: "2" });
    await detached.goto(longUrl.href);
    const earlyLine = preview.locator('[data-line-target="2"]');
    await earlyLine.waitFor();
    const more = detached.getByRole("button", { name: "Show more", exact: true });
    await detached.evaluate(() => { window.close = () => {}; });
    await open(detached.locator("#file-preview-close"));
    await detached.locator("#file-preview-notice").filter({ hasText: "You can close this browser tab." }).waitFor();
    assert(await more.isVisible());
    await open(detached.locator("#file-preview-goto"));
    const goLine = detached.locator("#file-preview-line-input");
    await goLine.fill("1:99999");
    await goLine.press("Enter");
    await detached.locator("#file-preview-line-error").filter({ hasText: "Column is outside this preview." }).waitFor();
    assert(!new URL(detached.url()).searchParams.has("previewBytes"));
    await goLine.press("Escape");
    await open(more);
    await detached.locator("#file-preview-notice").filter({ hasText: "256.0 KiB" }).waitFor();
    assert.equal(new URL(detached.url()).searchParams.get("previewBytes"), "262144");
    await detached.reload();
    await earlyLine.waitFor();
    await open(detached.locator("#file-preview-goto"));
    await goLine.fill("40001:2");
    await goLine.press("Enter");
    const lastMark = preview.locator('[data-line-target="40001"]');
    await lastMark.waitFor();
    assert.equal(await lastMark.textContent(), "i");
    assert(await more.isHidden());
    await detached.goBack();
    await earlyLine.waitFor();
    longUrl.searchParams.delete("line");
    const boundaryLine = Math.floor(131072 / "values\n".length) + 1;
    const digest = createHash("sha256").update("values").digest("hex");
    longUrl.searchParams.set("sourceLines", `${boundaryLine}.${digest}`);
    await detached.goto(longUrl.href);
    const boundaryMark = preview.locator(`[data-line-target="${boundaryLine}"]`);
    await boundaryMark.waitFor();
    assert.equal(await boundaryMark.textContent(), "values");
    assert.equal(new URL(detached.url()).searchParams.get("previewBytes"), "1048576");
    await detached.goBack();
    await earlyLine.waitFor();
    const jsonUrl = new URL(url);
    jsonUrl.search = new URLSearchParams({ view: "file", file: reportJson });
    await detached.goto(jsonUrl.href);
    const jsonText = preview.locator("pre[data-formatted]");
    await jsonText.waitFor();
    assert.equal(await jsonText.textContent(),
      '{\n  "total": 9007199254740993,\n  "total": 1.20e1000,\n  "values": [\n    "total",\n    {},\n    []\n  ]\n}');
    await open(detached.getByRole("button", { name: "Find in file", exact: true }));
    const jsonScope = detached.getByRole("combobox", { name: "Search JSON" });
    const jsonQuery = detached.getByRole("textbox", { name: "Find in file" });
    const jsonCount = detached.locator("#file-preview-find-count");
    const activeJsonMatch = () => detached.evaluate(() => {
      const [range] = CSS.highlights.get("file-preview-find");
      return [range.toString(), range.startContainer.parentElement.className];
    });
    await jsonQuery.fill("total");
    assert.equal(await jsonCount.textContent(), "1 of 3");
    await jsonScope.selectOption({ label: "Property names" });
    assert.equal(await jsonCount.textContent(), "1 of 2");
    await jsonQuery.press("Shift+Enter");
    assert.equal(await jsonCount.textContent(), "2 of 2");
    assert.deepEqual(await activeJsonMatch(), ["total", "tool-token-key"]);
    await jsonScope.selectOption({ label: "Values" });
    assert.equal(await jsonCount.textContent(), "1 of 1");
    assert.deepEqual(await activeJsonMatch(), ["total", "tool-token-string"]);
    await jsonQuery.fill("1.20e1000");
    assert.deepEqual(await activeJsonMatch(), ["1.20e1000", "tool-token-number"]);
    await jsonQuery.fill('"total"');
    assert.equal(await jsonCount.textContent(), "No matches");
    await open(detached.getByRole("button", { name: "Close find" }));
    await selectSource(4, 9);
    await open(share);
    await detached.waitForFunction(() => window.copiedSourceLink);
    const jsonLink = new URL(await detached.evaluate(() => window.copiedSourceLink));
    assert.equal(jsonLink.searchParams.has("sourceLines"), false);
    await open(detached.getByRole("button", { name: "Source", exact: true }));
    assert.equal(await preview.locator("pre").textContent(), texts.get(reportJson));
    await open(detached.getByRole("button", { name: "Find in file", exact: true }));
    assert(await jsonScope.isHidden());
    await open(detached.getByRole("button", { name: "Formatted", exact: true }));
    assert.equal(await jsonScope.inputValue(), "");
    await open(detached.getByRole("button", { name: "Close find" }));
    const linesUrl = new URL(jsonUrl);
    linesUrl.searchParams.set("file", reportLines);
    await detached.goto(linesUrl.href);
    await jsonText.waitFor();
    await open(detached.getByRole("button", { name: "Find in file", exact: true }));
    const records = detached.getByRole("button", { name: "Download matching records", exact: true });
    assert(await records.isDisabled());
    await jsonQuery.fill("coast");
    assert.equal(await jsonCount.textContent(), "1 of 7");
    await jsonQuery.press("Enter");
    const perRecord = detached.getByRole("checkbox", { name: "One match per record" });
    await perRecord.check();
    assert.equal(await jsonCount.textContent(), "1 of 4 records");
    await jsonQuery.press("Enter");
    assert.deepEqual(await activeJsonMatch(), ["coast", "tool-token-string"]);
    await download(detached, () => open(records), "report-matches.NDJSON",
      firstSample + secondSample + firstSample + '"coast"');
    await jsonScope.selectOption({ label: "Property names" });
    assert.equal(await jsonCount.textContent(), "2 of 2 records");
    assert.deepEqual(await activeJsonMatch(), ["coast", "tool-token-key"]);
    await download(detached, () => open(records), "report-matches.NDJSON", firstSample + firstSample);
    await jsonScope.selectOption({ label: "Values" });
    assert.equal(await jsonCount.textContent(), "2 of 2 records");
    await download(detached, () => open(records), "report-matches.NDJSON", secondSample + '"coast"');
    await jsonQuery.fill("absent");
    assert.equal(await jsonCount.textContent(), "No matching records");
    assert(await records.isDisabled());
    await open(detached.getByRole("button", { name: "Source", exact: true }));
    assert(await records.isHidden());
    await jsonQuery.fill("coast");
    await detached.getByRole("checkbox", { name: "One match per line", exact: true }).check();
    const sourceLines = detached.getByRole("button", { name: "Download matching lines", exact: true });
    await download(detached, () => open(sourceLines), "report.NDJSON-matches.txt",
      firstSample + secondSample + firstSample + '"coast"');
    jsonUrl.searchParams.set("line", "1");
    jsonUrl.searchParams.set("column", "3");
    await detached.goto(jsonUrl.href);
    await marked.waitFor();
    assert.equal(await marked.textContent(), "t");
    const tableUrl = new URL(url);
    tableUrl.search = new URLSearchParams({ view: "file", file: data });
    await detached.goto(tableUrl.href);
    const table = preview.getByRole("table", { name: "counts & totals.csv" });
    await table.getByRole("cell", { name: "Québec", exact: true }).waitFor();
    assert.deepEqual(await table.locator("tr").last().locator("td").allTextContents(), ["Québec", "4"]);
    await open(detached.getByRole("button", { name: "Source", exact: true }));
    await preview.locator(".preview-source").filter({ hasText: "Québec,4" }).waitFor();
    await open(detached.getByRole("button", { name: "Table", exact: true }));
    await table.waitFor();
    if (!mobile) {
      url.searchParams.set("file", data);
      url.searchParams.delete("line");
      await detached.goto(url.href);
      await open(detached.getByRole("button", { name: "Source", exact: true }));
      const code = preview.locator(".preview-source > code");
      const point = await code.evaluate((el) => {
        const text = el.firstChild, start = text.data.indexOf("Québec"), range = new Range();
        range.setStart(text, start);
        range.setEnd(text, start + 3);
        const box = range.getBoundingClientRect();
        return { x: box.x + 4, y: box.y + box.height / 2 };
      });
      for (let i = 0; i < 2; i++) {
        await detached.evaluate(() => { window.copiedSourceLink = null; });
        await detached.mouse.click(point.x, point.y, { clickCount: 3 });
        await share.click();
        await detached.waitForFunction(() => window.copiedSourceLink);
        const link = new URL(await detached.evaluate(() => window.copiedSourceLink));
        assert.equal(link.searchParams.get("sourceLines"), "4." + createHash("sha256").update("Québec,4").digest("hex"));
      }
      await code.evaluate((el) => {
        const text = el.firstChild, feedback = document.getElementById("row-feedback").firstChild;
        getSelection().setBaseAndExtent(text, text.data.indexOf("Québec"), feedback, 2);
        window.copiedSourceLink = null;
      });
      await share.click();
      await detached.waitForFunction(() => window.copiedSourceLink);
      assert.equal(new URL(await detached.evaluate(() => window.copiedSourceLink)).searchParams.has("sourceLines"), false);
    }
    const recordingPreview = new URL("/", origin);
    recordingPreview.searchParams.set("view", "file");
    recordingPreview.hash = "token=test";
    recordingPreview.searchParams.set("file", folder + "/field.wav");
    await detached.goto(recordingPreview.href);
    const player = preview.locator('audio[aria-label="field.wav"]');
    await player.waitFor();
    assert(await player.evaluate(el => el.controls && el.paused && el.preload === "none"));
    assert(await detached.getByRole("button", { name: "Download file", exact: true }).isVisible());
    recordingPreview.searchParams.set("audioTime", "1.125");
    await detached.goto(recordingPreview.href);
    await detached.waitForFunction(() => document.querySelector(".preview-audio")?.currentTime === 1.125);
    assert(await player.evaluate(el => el.paused));
    for (const seconds of [0.5, 0]) {
      await player.evaluate((el, time) => { el.currentTime = time; }, seconds);
      await detached.evaluate(() => { window.copiedSourceLink = null; });
      await open(detached.locator("#file-preview-copy-link"));
      await detached.waitForFunction(() => window.copiedSourceLink);
      const copied = new URL(await detached.evaluate(() => window.copiedSourceLink));
      assert.equal(copied.searchParams.get("audioTime"), seconds ? String(seconds) : null);
      assert.equal(copied.hash, "");
    }
    recordingPreview.searchParams.set("file", folder + "/invalid.wav");
    await detached.goto(recordingPreview.href);
    await preview.getByText("Download this file to open it in a compatible application.").waitFor();
    assert.equal(await preview.locator("audio").count(), 0);
    const picture = await detached.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 1800;
      canvas.height = 1200;
      return canvas.toDataURL("image/png");
    });
    const imagePath = folder + "/diagram.png";
    await detached.route("**/local-file/preview", (route) => {
      assert.equal(route.request().postDataJSON().path, imagePath);
      return route.fulfill({ json: {
        path: imagePath, name: "diagram.png", kind: "image", truncated: false, dataUrl: picture,
        size: Buffer.from(picture.split(",")[1], "base64").length,
      } });
    });
    recordingPreview.searchParams.set("file", imagePath);
    await detached.goto(recordingPreview.href);
    await detached.locator("#file-preview-meta").filter({ hasText: "1800 × 1200 px" }).waitFor();
    const picturePane = detached.locator("#file-preview-content");
    const img = picturePane.getByRole("img", { name: "diagram.png" });
    const fitted = await img.boundingBox();
    const space = await picturePane.boundingBox();
    assert(fitted.width <= space.width && fitted.height <= space.height);
    await open(detached.getByRole("button", { name: "Actual size", exact: true }));
    const actual = await img.boundingBox();
    assert.equal(actual.width, 1800);
    assert.equal(actual.height, 1200);
    assert(await picturePane.evaluate((e) => {
      e.scrollTo(e.scrollWidth, e.scrollHeight);
      return e.scrollLeft > 0 && e.scrollTop > 0;
    }));
    await open(detached.getByRole("button", { name: "Fit to screen", exact: true }));
    assert.equal((await img.boundingBox()).width, fitted.width);
    assert.deepEqual(await picturePane.evaluate((e) => [e.scrollLeft, e.scrollTop]), [0, 0]);
    await detached.close();
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
      0,
    );
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await new Promise((resolve) => server.close(resolve));
  }
}
if (require.main === module)
  (async () => {
    const b = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      for (const width of [1280, 320, 390]) await verify(b, width);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { download, verify };
