const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const current = "00000000-0000-4000-8000-000000000001";
const archive = {
  id: "00000000-0000-4000-8000-000000000002", name: "Winter ledger", cwd: "/field",
  source: "cli", archived: true, historyMode: "legacy", updatedAt: 1700000000,
  status: { type: "notLoaded" },
};
const query = "strasse.[2]";
const needle = "Straße.[2]";
const firstText = "🦦 " + needle + " in the old ledger.";
const laterText = "🦉 " + needle + " then " + needle + " on the next attempt.";
const lastText = "The final " + needle + " entry.";
const savedRows = [
  ["attempt-a", "reused", { type: "userMessage", id: "entry",
    content: [
      { type: "image" }, { type: "text", text: "[🦦 Straße](./map).[2] in the old ledger." },
      { type: "localImage" }, { type: "audio" }, { type: "localAudio" },
      { type: "skill", name: "Chart review" }, { type: "mention", name: "@guide" },
      { type: "mention", name: "Straße" },
    ], searchText: firstText }],
  ["attempt-b", "reused", { type: "agentMessage", id: "entry",
    text: laterText.replaceAll(needle, "**Straße**.\\[2\\]"), searchText: laterText }],
  ["last", "unique", { type: "agentMessage", id: "last-entry", text: lastText, searchText: lastText }],
];
const turn = ([cursor, id, item], exact) => ({
  id, status: "completed", itemsView: "full",
  items: [
    { type: "userMessage", id: "context", content: [{ type: "text", text: "Notes for " + cursor }] },
    exact ? item : { ...item, searchText: undefined },
  ],
});
function hit([turnCursor, turnId, item], last = false) {
  const start = last ? item.searchText.lastIndexOf(needle) : item.searchText.indexOf(needle);
  return { turnCursor, turnId, itemId: item.id, role: item.type === "userMessage" ? "user" : "assistant",
    snippet: item.searchText, snippetMatchRange: { start, end: start + needle.length } };
}

async function verify(browser, phone) {
  const rows = structuredClone(savedRows);
  let firstPage = rows.slice(0, 2);
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1280, height: 800 }, isMobile: phone, hasTouch: phone,
  });
  const searches = [], reads = [], history = [], writes = [];
  let retry = true, delay, release, empty = false, restored = false, refuseRestore = true, finishRestore;
  let failFirstPage = false;
  const use = el => phone ? el.tap() : el.press("Enter");
  try {
    await fixture([current], ({ peer, id, method, params }) => {
      const send = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "codex/0.180.0", webArchiveOccurrences: true, webArchivePreview: true });
      else if (method === "thread/list" && params.archived) send({ data: restored ? [] : [archive], nextCursor: null });
      else if (method === "thread/search" && params.archived) {
        send({ data: [{ thread: archive, snippet: "A strasse.[2] entry" }], nextCursor: null });
      } else if (method === "web/archive/searchOccurrences") {
        assert.equal(params.threadId, archive.id);
        assert.equal(params.searchTerm, query);
        assert.equal(params.limit, 25);
        searches.push(params.cursor ?? null);
        if (empty) send({ data: [], nextCursor: null });
        else if (!params.cursor && failFirstPage) {
          failFirstPage = false;
          peer.send(JSON.stringify({ id, error: { code: -32000, message: "Search unavailable" } }));
        } else if (!params.cursor) send({ data: firstPage.map(row => hit(row)), nextCursor: "more+/=" });
        else if (retry) {
          retry = false;
          peer.send(JSON.stringify({ id, error: { code: -32000, message: "Temporarily unavailable" } }));
        } else {
          assert.equal(params.cursor, "more+/=");
          send({ data: [hit(rows[1], true), hit(rows[2])], nextCursor: null });
        }
      } else if (method === "thread/turns/list" && params.threadId === archive.id) {
        if (params.webArchiveMatchItem) {
          const row = rows.find(([cursor]) => cursor === params.cursor);
          assert(row);
          assert.equal(params.limit, 1);
          assert.equal(params.webArchiveMatchItem, row[2].id);
          reads.push(row[0]);
          const saved = turn(row, true);
          const { type, id, searchText, content } = row[2];
          saved.items[1] = { type, id, searchText, ...(content && {
            content: phone ? content.filter(part => part.type !== "text") : content,
          }) };
          const answer = () => send({ data: [saved], nextCursor: null, backwardsCursor: row[0] });
          if (delay) { release = answer; delay(); delay = null; } else answer();
        } else {
          assert.equal(params.webArchivePreview, true);
          history.push(params.cursor ?? null);
          send({ data: (params.cursor ? [rows[0]] : [rows[2], rows[1]]).map(row => turn(row, false)),
            nextCursor: params.cursor ? null : "older" });
        }
      } else if (method === "thread/unarchive" && params.threadId === archive.id) {
        writes.push(method);
        if (refuseRestore) {
          refuseRestore = false;
          peer.send(JSON.stringify({ id, error: { code: -32000, message: "Please retry" } }));
        } else {
          restored = true;
          finishRestore = () => send({ thread: { ...archive, archived: false } });
        }
      } else if (method === "thread/resume" && params.threadId === archive.id) {
        writes.push(method);
        send({ thread: { ...archive, archived: false }, initialTurnsPage: { data: [], nextCursor: null } });
      } else {
        if (params?.threadId === archive.id && ["thread/unarchive", "thread/resume", "thread/readState/update",
          "web/catalog/readState/update"].includes(method)) writes.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + current + "#token=test");
    const draft = "Keep this draft.";
    await page.locator("#message:enabled").fill(draft);
    if (phone) await use(page.locator("#back"));
    const url = page.url();
    await use(page.locator("#switch-session"));
    const picker = page.locator("#navigator[open]"), field = picker.locator("#navigator-search");
    const archived = picker.getByRole("button", { name: "Archived", exact: true });
    await use(archived);
    await field.fill(query);
    await use(picker.getByRole("button", { name: "Search saved messages" }));
    const result = picker.getByRole("gridcell", { name: /^Preview Winter ledger/ });
    await expect(result).toBeVisible();
    if (phone) await result.tap();
    else { await field.focus(); await field.press("Enter"); }
    const preview = page.getByRole("dialog", { name: "Archived session preview" });
    const button = name => preview.getByRole("button", { name, exact: true });
    const mark = preview.locator("mark"), pos = preview.locator("#archive-match-position");
    async function checkMatch(text, start, label) {
      await expect(pos).toHaveText(label);
      await expect(mark).toHaveText(needle);
      assert.deepEqual(await mark.evaluate(node => [node.parentNode.textContent, node.previousSibling.textContent.length]),
        [text, start]);
      assert(await mark.evaluate(node => {
        const rect = node.getBoundingClientRect(), pane = node.closest('[role="region"]').getBoundingClientRect();
        return rect.top >= pane.top - 1 && rect.bottom <= pane.bottom + 1;
      }));
    }
    await checkMatch(firstText, firstText.indexOf(needle), "Match 1");
    const prompt = mark.locator("xpath=ancestor::article");
    await expect(prompt).toHaveClass("archive-prompt");
    assert.deepEqual((await prompt.innerText()).split("\n").filter(Boolean), [
      "You", firstText, "Image attachment", "Image attachment", "Audio attachment", "Audio attachment",
      "Chart review", "@guide",
    ]);
    await expect(button("Previous match")).toBeDisabled();
    await expect(button("Export this turn")).toHaveCount(0);
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async value => { window.copiedId = value; } },
    }));
    const next = button("Next match"), prev = button("Previous match"), refresh = button("Search again");
    await expect(refresh).toBeHidden();
    if (phone) {
      for (const control of [prev, next, button("Browse turns")]) {
        const { width, height } = await control.boundingBox();
        assert(width >= 44 && height >= 44);
      }
      await next.tap();
    } else {
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await expect(next).toBeFocused();
      await page.keyboard.press("Space");
    }
    await checkMatch(laterText, laterText.indexOf(needle), "Match 2");
    await expect(mark.locator("xpath=ancestor::article")).toHaveClass("archive-reply");
    await use(button("Copy turn ID"));
    assert.equal(await page.evaluate(() => window.copiedId), "reused");
    await use(next);
    await expect(preview.getByText(/Temporarily unavailable/)).toBeVisible();
    await expect(refresh).toBeVisible();
    await use(button("Retry match"));
    await checkMatch(laterText, laterText.lastIndexOf(needle), "Match 3 of 4");
    if (!phone) await expect(next).toBeFocused();
    assert.deepEqual(searches, [null, "more+/=", "more+/="]);
    assert.deepEqual(reads, ["attempt-a", "attempt-b", "attempt-b"]);
    assert.deepEqual(history, []);
    await use(next);
    await checkMatch(lastText, lastText.indexOf(needle), "Match 4 of 4");
    await expect(next).toBeDisabled();
    await expect(button("Export this turn")).toBeVisible();
    await use(prev);
    await checkMatch(laterText, laterText.lastIndexOf(needle), "Match 3 of 4");
    const editedText = "Edited " + lastText;
    Object.assign(rows[2][2], { text: editedText, searchText: editedText });
    await use(next);
    await expect(preview.getByText(/This saved match changed/)).toBeVisible();
    await expect(mark).toHaveCount(0);
    await use(prev);
    await checkMatch(laterText, laterText.lastIndexOf(needle), "Match 3 of 4");
    await use(button("Browse turns"));
    await expect(button("Load older turns")).toBeVisible();
    await use(button("Load older turns"));
    await expect(preview.getByText("Notes for attempt-a", { exact: true })).toBeVisible();
    await expect(preview.getByText("Notes for attempt-b", { exact: true })).toBeVisible();
    await expect(button("Export this turn")).toHaveCount(1);
    await expect(button("Copy turn ID")).toHaveCount(3);
    await use(button("Back to matches"));
    await checkMatch(laterText, laterText.lastIndexOf(needle), "Match 3 of 4");
    assert.deepEqual(history, [null, "older"]);
    await use(next);
    await expect(refresh).toBeVisible();
    const beforeRefresh = searches.length;
    firstPage = [rows[1]];
    failFirstPage = true;
    await use(refresh);
    await expect(preview.getByText(/Search unavailable/)).toBeVisible();
    await expect(refresh).toBeHidden();
    const retryMatch = button("Retry match");
    if (!phone) await expect(retryMatch).toBeFocused();
    await use(retryMatch);
    await checkMatch(laterText, laterText.indexOf(needle), "Match 1");
    await expect(prev).toBeDisabled();
    await expect(button("Export this turn")).toHaveCount(0);
    await expect(refresh).toBeHidden();
    if (!phone) await expect(next).toBeFocused();
    await use(next);
    await checkMatch(laterText, laterText.lastIndexOf(needle), "Match 2 of 3");
    await use(next);
    await checkMatch(editedText, editedText.indexOf(needle), "Match 3 of 3");
    assert.deepEqual(searches.slice(beforeRefresh), [null, null, "more+/="]);
    const pending = new Promise(resolve => { delay = resolve; });
    await use(prev);
    await pending;
    if (phone) await use(button("Close")); else await page.keyboard.press("Escape");
    await expect(preview).toBeHidden();
    release();
    await expect(phone ? result : field).toBeFocused();
    retry = true;
    await use(result);
    await checkMatch(laterText, laterText.indexOf(needle), "Match 1");
    await use(next);
    await expect(preview.getByText(/Temporarily unavailable/)).toBeVisible();
    await expect(mark).toHaveText(needle);
    empty = true;
    await use(refresh);
    await expect(preview.getByText("No matching saved messages.", { exact: true })).toBeVisible();
    await expect(pos).toBeEmpty();
    await expect(mark).toHaveCount(0);
    await expect(refresh).toBeVisible();
    await use(button("Browse turns"));
    await expect(preview.getByText("Notes for last", { exact: true })).toBeVisible();
    await use(button("Load older turns"));
    await expect(preview.getByText("Notes for attempt-a", { exact: true })).toBeVisible();
    await expect(preview.getByText("Notes for attempt-b", { exact: true })).toBeVisible();
    await expect(button("Export this turn")).toHaveCount(1);
    await use(button("Close"));
    assert.equal(page.url(), url);
    assert.equal(await field.inputValue(), query);
    assert.equal(await page.evaluate(id => sessionStorage.getItem("codex-draft:" + id), current), draft);
    assert.deepEqual(writes, []);
    empty = false;
    const reading = new Promise(resolve => { delay = resolve; });
    await use(result);
    await reading;
    await use(button("Restore and open"));
    await expect(preview.getByText(/Could not restore this session/)).toBeVisible();
    release();
    await checkMatch(laterText, laterText.indexOf(needle), "Match 1");
    const moving = new Promise(resolve => { delay = resolve; });
    await use(next);
    await moving;
    await use(button("Restore and open"));
    await expect.poll(() => restored).toBe(true);
    release();
    await page.waitForTimeout(50);
    finishRestore();
    await page.waitForFunction(id => new URL(location.href).searchParams.get("thread") === id, archive.id, { timeout: 5000 });
    assert.deepEqual(writes, ["thread/unarchive", "thread/unarchive", "thread/resume"]);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const phone of [false, true]) await verify(browser, phone); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
