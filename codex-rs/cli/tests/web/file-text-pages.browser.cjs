const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { chromium, webkit } = require("playwright");
const { download } = require("./file-preview.browser.cjs");
const { fixture, origin } = require("./row-actions.browser.cjs");

const initial = 128 * 1024, maximum = 1024 * 1024;
const id = "00000000-0000-4000-8000-000000000091", path = "/project/readings.jsonl";
const text = Array.from({ length: 2000 }, (_, sample) =>
  JSON.stringify({ sample, note: `poppy-${sample}- ${"under the orchard ".repeat(48)}` })
).join("\n");

function records(start, end) {
  const lines = text.slice(start, end).split("\n");
  if (start > 0 && text[start - 1] !== "\n") lines.shift();
  if (end < text.length && text[end - 1] !== "\n") lines.pop();
  return lines.filter(Boolean).map(line => JSON.parse(line).sample);
}

async function verify(browser, touch) {
  const context = await browser.newContext({
    viewport: { width: touch ? 320 : 1120, height: touch ? 740 : 800 },
    isMobile: touch, hasTouch: touch, reducedMotion: "reduce",
  });
  try {
    await fixture([id])(context);
    await context.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async value => { window.copiedSection = value; } },
    }));
    let paging = true, knownSize = true;
    const requests = [];
    await context.route("**/local-file/preview", async route => {
      const req = route.request(), headers = req.headers();
      assert.equal(req.postDataJSON().path, path);
      const limit = Number(headers["x-codex-preview-text-bytes"]);
      const cursor = headers["x-codex-preview-text-page"];
      let position = headers["x-codex-preview-text-position"];
      requests.push({ limit, cursor, position, regularFile: req.postDataJSON().regularFile });
      let start = position === "end" ? Math.max(0, text.length - limit) : 0;
      let end = Math.min(text.length, start + limit);
      if (paging && cursor !== "current") {
        assert.equal(position, "start");
        const match = /^(after|before):(0|[1-9]\d*)$/.exec(cursor);
        assert(match, cursor);
        const raw = BigInt(match[2]);
        const anchor = raw > BigInt(text.length) ? text.length : Number(raw);
        start = match[1] === "after" ? anchor : Math.max(0, anchor - limit);
        end = match[1] === "before" ? anchor : Math.min(text.length, anchor + limit);
        position = "window";
      }
      await route.fulfill({ json: {
        kind: "text", path, name: "readings.jsonl", size: knownSize ? text.length : null,
        text: text.slice(start, end), truncated: start > 0 || end < text.length,
        textPreviewBytes: limit, maxTextPreviewBytes: maximum, textPreviewPosition: position,
        ...(position !== "start" && { startsMidLine: start > 0 && text[start - 1] !== "\n" }),
        ...(position === "window" && { endsMidLine: end < text.length && end > 0 && text[end - 1] !== "\n" }),
        ...(paging && knownSize && { textPage: {
          start: String(start), end: String(end), total: String(text.length),
          previous: start ? `before:${start}` : null,
          next: end < text.length ? `after:${end}` : null,
        } }),
      } });
    });
    const page = await context.newPage();
    const panel = page.locator("#file-preview"), pane = page.locator("#file-preview-content");
    const next = page.locator("#file-preview-text-next"), previous = page.locator("#file-preview-text-previous");
    const query = page.locator("#file-preview-query"), counter = page.locator("#file-preview-find-count");
    const act = el => touch ? el.tap() : el.click();
    async function showPage(start, end) {
      const expected = records(start, end);
      const formatted = pane.locator("pre[data-formatted]");
      await formatted.filter({ hasText: `poppy-${expected[0]}-` }).waitFor();
      const samples = await formatted.evaluate(el =>
        Array.from(el.textContent.matchAll(/"sample": (\d+)/g), match => Number(match[1]))
      );
      assert.deepEqual(samples, expected);
    }
    function pageUrl(cursor) {
      const url = new URL(origin);
      url.searchParams.set("thread", id);
      url.searchParams.set("file", path);
      if (cursor !== null) url.searchParams.set("textPage", cursor);
      url.hash = "token=fixture";
      return url.href;
    }
    await page.goto(pageUrl(null));
    await page.locator('#connection[data-state="connected"]').waitFor({ state: "attached" });
    await showPage(0, initial);
    await act(page.locator("#file-preview-find"));
    const middleRecords = records(initial, 2 * initial);
    const needle = `poppy-${middleRecords[Math.floor(middleRecords.length / 2)]}-`;
    await query.fill(needle);
    await page.locator("#file-preview-find-case").check();
    await counter.filter({ hasText: "No matches in preview" }).waitFor();
    if (touch) await act(next);
    else {
      const firstUrl = page.url();
      await pane.press("PageDown");
      await page.waitForFunction(() => document.getElementById("file-preview-content").scrollTop > 1);
      assert.equal(page.url(), firstUrl);
      await pane.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await query.press("PageDown");
      await pane.focus();
      for (const options of [{ shiftKey: true }, { repeat: true }, { isComposing: true }]) {
        assert(await pane.evaluate((el, options) => el.dispatchEvent(new KeyboardEvent("keydown", {
          key: "PageDown", bubbles: true, cancelable: true, ...options,
        })), options));
      }
      assert.equal(page.url(), firstUrl);
      await pane.press("PageDown");
    }
    await showPage(initial, 2 * initial);
    assert.equal(new URL(page.url()).searchParams.get("textPage"), `after:${initial}`);
    assert.equal(await query.inputValue(), needle);
    assert(await page.locator("#file-preview-find-case").isChecked());
    await counter.filter({ hasText: "1 of 1 in preview" }).waitFor();
    assert(await pane.evaluate(el => el.scrollTop < 2));
    if (!touch) assert(await pane.evaluate(el => el === document.activeElement));
    await query.press("Enter");
    assert(await pane.evaluate(el => el.scrollTop > el.clientHeight));
    await panel.getByRole("checkbox", { name: "One match per record" }).check();
    await query.fill("orchard");
    assert.equal(await counter.textContent(), `1 of ${middleRecords.length} records in preview`);
    const sourceLines = text.split("\n");
    const matchingRecords = middleRecords.map(index => sourceLines[index] + "\n").join("");
    const recordsButton = panel.getByRole("button", { name: "Download matching records in preview" });
    await download(page, () => act(recordsButton), "readings-preview-matches.jsonl", matchingRecords);
    await act(page.locator("#file-preview-find-close"));
    await act(next);
    await showPage(2 * initial, 3 * initial);
    if (touch) await act(previous);
    else await pane.press("PageUp");
    await showPage(initial, 2 * initial);
    assert.equal(new URL(page.url()).searchParams.get("textPage"), `before:${2 * initial}`);
    assert(await pane.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop <= 1));
    if (!touch) assert(await pane.evaluate(el => el === document.activeElement));
    await act(page.locator("#file-preview-source"));
    const code = pane.locator("pre.preview-source:not([data-formatted]) code");
    await code.waitFor();
    assert.equal(await code.textContent(), text.slice(initial, 2 * initial));
    await act(page.locator("#file-preview-find"));
    await query.fill("orchard");
    const matchingLines = panel.getByRole("button", { name: "Download matching lines in preview", exact: true });
    await download(page, () => act(matchingLines), "readings.jsonl-preview-matches.txt", matchingRecords);
    await act(page.locator("#file-preview-find-close"));
    await code.evaluate(el => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) if (walker.currentNode.length > 4) {
        getSelection().setBaseAndExtent(walker.currentNode, 0, walker.currentNode, 4);
        return;
      }
      throw new Error("Expected section text");
    });
    await act(page.locator("#file-preview-copy-link"));
    await page.waitForFunction(() => window.copiedSection);
    const shared = new URL(await page.evaluate(() => window.copiedSection));
    assert.equal(shared.searchParams.get("textPage"), `before:${2 * initial}`);
    assert.equal(shared.hash, "");
    for (const key of ["line", "sourceLines", "lineHash", "previewPosition"]) assert(!shared.searchParams.has(key), key);
    await page.goBack();
    await pane.locator("code").filter({ hasText: `poppy-${records(2 * initial, 3 * initial)[1]}-` }).waitFor();
    await act(page.locator("#file-preview-close"));
    await panel.waitFor({ state: "hidden" });
    assert(!new URL(page.url()).searchParams.has("textPage"));

    shared.hash = "token=fixture";
    await page.goto(shared.href);
    await showPage(initial, 2 * initial);
    assert(await pane.evaluate(el => el.scrollTop < 2));
    await act(page.locator("#file-preview-text-end"));
    await showPage(text.length - initial, text.length);
    await act(previous);
    await showPage(text.length - 2 * initial, text.length - initial);
    assert.equal(new URL(page.url()).searchParams.get("textPage"), `before:${text.length - initial}`);
    paging = false;
    await page.goto(shared.href);
    await pane.locator("code").filter({ hasText: "poppy-0-" }).waitFor();
    await page.locator("#file-preview-notice-text").filter({ hasText: /beginning/i }).waitFor();
    assert(await next.isHidden() && await previous.isHidden());
    const goTo = page.locator("#file-preview-goto");
    const positionMode = panel.getByRole("button", { name: "File position", exact: true });
    const byte = panel.getByLabel("Byte or percentage", { exact: true });
    const line = panel.getByLabel("Line or range", { exact: true });
    await act(goTo);
    assert(await line.isVisible() && await positionMode.isHidden());
    await act(panel.getByRole("button", { name: "Cancel", exact: true }));

    paging = true;
    await page.goto(pageUrl("after:18446744073709551615"));
    await previous.waitFor();
    assert(await next.isHidden() || await next.isDisabled());
    const eofUrl = page.url();
    await pane.press("PageDown");
    assert.equal(page.url(), eofUrl);
    await act(previous);
    await showPage(text.length - initial, text.length);
    const count = requests.length;
    await page.goto(pageUrl("after:18446744073709551616"));
    await page.locator("#file-preview-error").filter({ hasText: "Invalid file section link." }).waitFor();
    assert(requests.slice(count).every(req => req.cursor !== "after:18446744073709551616"));

    const cited = new URL(pageUrl(null));
    cited.searchParams.set("line", "1");
    cited.searchParams.set("lineHash", createHash("sha256").update(text.slice(0, text.indexOf("\n"))).digest("hex"));
    const limit = 2 * initial;
    cited.searchParams.set("previewBytes", String(limit));
    await page.goto(cited.href);
    const mark = pane.locator("[data-line-target]");
    await mark.waitFor();
    const before = requests.length;
    await act(next);
    await pane.locator("code").filter({ hasText: `poppy-${records(limit, 2 * limit)[1]}-` }).waitFor();
    assert.equal(await mark.count(), 0);
    await page.goBack();
    await mark.waitFor();
    assert(requests.slice(before).every(req => req.regularFile === true));

    async function openPosition() {
      if (touch) await act(goTo);
      else {
        await goTo.focus();
        await page.keyboard.press("Control+g");
        assert(await line.evaluate(el => el === document.activeElement));
      }
      await act(positionMode);
      assert(await byte.evaluate(el => el === document.activeElement));
    }
    const submit = () => touch ? act(page.locator("#file-preview-line-submit")) : byte.press("Enter");
    await openPosition();
    if (touch) {
      for (const control of [byte, positionMode, page.locator("#file-preview-line-submit")]) {
        const box = await control.boundingBox();
        assert(box.height >= 44 && box.x >= 0 && box.x + box.width <= 320);
      }
    }
    const countBeforeInvalid = requests.length, citedUrl = page.url();
    for (const invalid of ["100.5%", String(text.length + 1), "0"]) {
      await byte.fill(invalid);
      await submit();
      assert(await page.locator("#file-preview-line-error").textContent());
      assert.equal(await byte.getAttribute("aria-invalid"), "true");
      assert.equal(page.url(), citedUrl);
      assert.equal(requests.length, countBeforeInvalid);
    }
    await byte.fill("12.5%");
    await act(panel.getByRole("button", { name: "Line", exact: true }));
    assert.equal(await line.inputValue(), "1");
    await act(positionMode);
    assert.equal(await byte.inputValue(), "12.5%");
    await submit();
    const offset = Math.floor(text.length / 8);
    await code.filter({ hasText: `poppy-${records(offset, offset + limit)[1]}-` }).waitFor();
    assert.equal(await code.textContent(), text.slice(offset, offset + limit));
    assert.equal(new URL(page.url()).searchParams.get("textPage"), `after:${offset}`);
    assert.equal(await mark.count(), 0);
    await openPosition();
    const nextOffset = 3 * initial + 7;
    await byte.fill(String(nextOffset + 1));
    await submit();
    await code.filter({ hasText: `poppy-${records(nextOffset, nextOffset + limit)[1]}-` }).waitFor();
    assert.equal(await code.textContent(), text.slice(nextOffset, nextOffset + limit));
    assert.equal(new URL(page.url()).searchParams.get("textPage"), `after:${nextOffset}`);
    await openPosition();
    await byte.fill("100%");
    await submit();
    await code.filter({ hasText: "poppy-1999-" }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("previewPosition"), "end");
    await openPosition();
    await byte.fill("1");
    await submit();
    await code.filter({ hasText: "poppy-0-" }).waitFor();
    assert.equal(await mark.count(), 0);
    assert.equal(new URL(page.url()).searchParams.get("textPage"), "after:0");
    for (const req of requests.slice(countBeforeInvalid)) {
      assert.equal(req.limit, limit);
      assert.equal(req.regularFile, true);
    }

    knownSize = false;
    await page.goto(pageUrl(null));
    await showPage(0, initial);
    await page.locator("#file-preview-notice-text").filter({ hasText: "Showing the first 128.0 KiB." }).waitFor();
    assert(await previous.isHidden() && await next.isHidden());
    const unpagedUrl = page.url();
    await pane.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await pane.press("PageDown");
    assert.equal(page.url(), unpagedUrl);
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
