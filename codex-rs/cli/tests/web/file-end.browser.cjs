const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000090";
const file = "/project/trail.jsonl", initial = 128 * 1024, maximum = 1024 * 1024;
const first = JSON.stringify({ message: "Trail begins" });
const record = JSON.stringify({ message: "Over the ridge ".repeat(64) }) + "\n";
const ledger = first + "\n" + record.repeat(1300) + JSON.stringify({ message: "Last checkpoint" });
const digest = value => createHash("sha256").update(value).digest("hex");

async function verify(browser, touch) {
  const context = await browser.newContext({
    viewport: { width: touch ? 320 : 1200, height: touch ? 740 : 800 },
    isMobile: touch, hasTouch: touch, reducedMotion: "reduce",
  });
  try {
    let contents = ledger, watch, heldEnd, legacy = false;
    const reads = [];
    await fixture([id], ({ method, params, peer, id: rpc }) => {
      let result;
      if (method === "thread/resume" || method === "thread/read") {
        result = {
          thread: { id, cwd: "/project", name: "Trail survey", source: "cli", historyMode: "paginated",
            canAcceptDirectInput: true, status: { type: "idle" } },
          initialTurnsPage: { data: [{ id: "survey", status: "completed", items: [{
            id: "ledger", type: "agentMessage", phase: "final_answer", text: "Read the [trail ledger](trail.jsonl).",
          }] }], nextCursor: null },
        };
      } else if (method === "web/filePreview/watch") {
        watch = { id: params.watchId, peer };
        result = {};
      } else return false;
      peer.send(JSON.stringify({ id: rpc, result }));
      return true;
    })(context);
    await context.route("**/local-file/preview", async route => {
      const request = route.request(), headers = request.headers(), params = request.postDataJSON();
      assert.equal(params.path, file);
      const header = headers["x-codex-preview-text-position"];
      const requested = header ?? "start";
      assert(["start", "end"].includes(requested));
      const position = legacy ? "start" : requested;
      const limit = Number(headers["x-codex-preview-text-bytes"]);
      const start = position === "end" ? Math.max(0, contents.length - limit) : 0;
      const text = contents.slice(start, start + limit);
      const revision = digest([position, start, limit, text].join("\n"));
      reads.push({ requested, limit, regularFile: params.regularFile });
      const responseHeaders = { "x-codex-preview-revision": revision };
      if (headers["x-codex-preview-revision"] === revision)
        return route.fulfill({ status: 204, headers: responseHeaders });
      const response = { headers: responseHeaders, json: {
        name: "trail.jsonl", path: file, kind: "text", size: contents.length, text,
        truncated: contents.length > limit, textPreviewBytes: limit, maxTextPreviewBytes: maximum,
        ...(!legacy && header && { textPreviewPosition: position }),
        ...(!legacy && position === "end" && { startsMidLine: start > 0 && contents[start - 1] !== "\n" }),
      } };
      const held = requested === "end" && heldEnd;
      if (held) {
        heldEnd = null;
        await held.resume;
      }
      try {
        await route.fulfill(response);
      } finally {
        if (held) held.finished();
      }
    });
    await context.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async value => { window.copiedFileLink = value; } },
    }));
    const page = await context.newPage();
    const pane = page.locator("#file-preview-content"), position = page.locator("#file-preview-position");
    const formatted = pane.locator("pre[data-formatted]"), code = pane.locator("pre code");
    const click = locator => touch ? locator.tap() : locator.click();
    const atBottom = () => page.waitForFunction(() => {
      const el = document.getElementById("file-preview-content");
      return el.scrollHeight > el.clientHeight && el.scrollHeight - el.clientHeight - el.scrollTop < 3;
    });
    const append = message => {
      contents += "\n" + JSON.stringify({ message });
      assert(watch);
      watch.peer.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId: watch.id } }));
    };

    await page.goto(`${origin}/?thread=${id}#token=fixture`);
    await click(page.getByRole("link", { name: "trail ledger" }));
    await formatted.filter({ hasText: "Trail begins" }).waitFor();
    assert.equal((await position.textContent()).trim(), "Show end");
    await click(position);
    await formatted.filter({ hasText: "Last checkpoint" }).waitFor();
    await atBottom();
    assert.equal(new URL(page.url()).searchParams.get("previewPosition"), "end");
    assert.equal((await position.textContent()).trim(), "Show beginning");
    assert(!(await formatted.textContent()).includes("Trail begins"));
    assert(reads.some(read => read.requested === "end" && read.limit === initial));
    append("Bridge report");
    await formatted.filter({ hasText: "Bridge report" }).waitFor();
    await atBottom();
    await pane.evaluate(el => { el.scrollTop = Math.floor(el.scrollHeight / 2); });
    append("Camp report");
    await formatted.filter({ hasText: "Camp report" }).waitFor();
    assert(await pane.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop > el.clientHeight));

    await click(page.locator("#file-preview-more"));
    await page.waitForFunction(() => new URL(location.href).searchParams.get("previewBytes") === "262144");
    await formatted.filter({ hasText: "Camp report" }).waitFor();
    assert(reads.some(read => read.requested === "end" && read.limit === initial * 2));
    await click(page.locator("#file-preview-source"));
    await pane.locator("pre.preview-source:not([data-formatted])").waitFor();
    await code.evaluate(el => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        if (walker.currentNode.length >= 4) {
          getSelection().setBaseAndExtent(walker.currentNode, 0, walker.currentNode, 4);
          return;
        }
      }
      throw new Error("Expected file contents");
    });
    await click(page.locator("#file-preview-copy-link"));
    await page.waitForFunction(() => window.copiedFileLink);
    const shared = new URL(await page.evaluate(() => window.copiedFileLink));
    assert.equal(shared.searchParams.get("view"), "file");
    assert.equal(shared.hash, "");
    assert.equal(shared.searchParams.get("previewPosition"), "end");
    for (const key of ["line", "endLine", "lineHash", "sourceLines"]) assert(!shared.searchParams.has(key), key);
    await click(page.locator("#file-preview-find"));
    const query = page.locator("#file-preview-query"), findCount = page.locator("#file-preview-find-count");
    await query.fill("Last checkpoint");
    await page.locator("#file-preview-find-case").check();
    await findCount.filter({ hasText: "1 of 1 in preview" }).waitFor();
    await page.evaluate(() => { window.copiedFileLink = null; });
    await click(page.locator("#file-preview-copy-link"));
    await page.waitForFunction(href => window.copiedFileLink === href, shared.href);
    await click(position);
    await code.filter({ hasText: "Trail begins" }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("previewPosition"), null);
    assert.equal(await query.inputValue(), "Last checkpoint");
    assert(await page.locator("#file-preview-find-case").isChecked());
    await findCount.filter({ hasText: "No matches in preview" }).waitFor();
    const close = page.locator("#file-preview-close");
    await click(close);
    await page.locator("#file-preview").waitFor({ state: "hidden" });
    assert(!new URL(page.url()).searchParams.has("file"));
    assert.equal(new URL(page.url()).searchParams.get("thread"), id);

    shared.hash = "token=fixture";
    await page.goto(shared.href);
    await code.filter({ hasText: "Camp report" }).waitFor();
    await atBottom();
    legacy = true;
    await page.reload();
    await page.locator("#file-preview-notice-text").filter({ hasText: "This host returned the beginning of the file." }).waitFor();
    await code.filter({ hasText: "Trail begins" }).waitFor();
    assert(!(await pane.textContent()).includes("Camp report"));

    legacy = false;
    await page.goto(`${origin}/?thread=${id}&file=${encodeURIComponent(file)}&line=1&lineHash=${digest(first)}#token=fixture`);
    await pane.locator("[data-line-target]").filter({ hasText: "Trail begins" }).waitFor();
    const before = reads.length;
    await click(position);
    await code.filter({ hasText: "Camp report" }).waitFor();
    assert.equal(await pane.locator("[data-line-target]").count(), 0);
    await page.goBack();
    await pane.locator("[data-line-target]").filter({ hasText: "Trail begins" }).waitFor();
    const switched = reads.slice(before);
    assert(switched.some(r => r.requested === "end"));
    assert(switched.every(r => r.regularFile === true));

    let release, finished;
    const done = new Promise(resolve => { finished = resolve; });
    heldEnd = { resume: new Promise(resolve => { release = resolve; }), finished };
    await Promise.all([
      page.waitForRequest(req => req.headers()["x-codex-preview-text-position"] === "end"),
      click(position),
    ]);
    await click(close);
    await page.locator("#file-preview").waitFor({ state: "hidden" });
    const closed = new URL(page.url());
    assert.equal(closed.searchParams.get("thread"), id);
    for (const key of ["file", "line", "lineHash", "previewPosition"]) assert(!closed.searchParams.has(key));
    release();
    await done;
    assert(await pane.isHidden());
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const touch of [false, true]) await verify(browser, touch);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
