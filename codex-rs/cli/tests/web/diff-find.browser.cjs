const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000101";
const paths = ["rules/accounts.ts", "rules/ledger.ts", "rules/shipping.ts"];
const needle = "Ledger.+[X]";
const longQuery = "AbCdEf".repeat(6400);
const longFile = "identifiers.txt";
const statement = "const invoiceDepartment = 418";
const oldStatement = "const previousCategory = 418";
const indented = (text) => `${" ".repeat(180)}${text};`;
function patch(path, before, after) {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -12 +30 @@\n-${before}\n+${after}\n`;
}
const itemPath = "records.log";
const itemChange = (line, value) => ({
  path: itemPath, kind: { type: "update" }, diff: `@@ -1 +${line} @@\n-old\n+${value}\n`,
});
const latest = {
  id: "recent",
  status: "completed",
  items: [
    { type: "fileChange", id: "first-record", status: "completed", changes: [itemChange(5, "key=one")] },
    { type: "fileChange", id: "second-record", status: "completed", changes: [itemChange(6, "key=blue")] },
  ],
  diff:
    patch(paths[0], indented(oldStatement), indented(statement)) +
    patch(paths[1], `check${needle}()`, "validate()") +
    patch(paths[2], "old()", `check${needle.toUpperCase()}()`) +
    patch(longFile, longQuery, longQuery.toLowerCase()) +
    patch("second.txt", "Before AbCdEf Fee=0 Fee=1 fee=0 fee=1", "After abcdef") +
    "diff --git a/rates.txt b/rates.txt\n@@ -8,2 +10,3 @@ base_surcharge\n" +
    " surcharge率 unchanged\n-surcharge retired\n+SURCHARGE active\n+surcharge pending FEE=0 FEE=1\n" +
    "diff --git a/raw.txt b/raw.txt\n+surcharge unclassified\n",
};
const older = {
  id: "earlier",
  status: "completed",
  items: [],
  diff: patch("old.ts", "legacy()", `check${needle}()`),
};
async function check(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 390 : 1200, height: 800 },
    hasTouch: phone,
    isMobile: phone,
  });
  page.setDefaultTimeout(6000);
  const panel = page.locator("#diff-panel[open]"),
    query = panel.locator("#diff-find-query");
  const act = (node) => (phone ? node.tap() : node.click());
  const options = async () => {
    const menu = page.locator("#diff-options-toggle");
    if (
      (await menu.isVisible()) &&
      (await menu.getAttribute("aria-expanded")) !== "true"
    )
      await act(menu);
  };
  let deliverEarlier, historyRequested, connection;
  const historyRequest = new Promise((resolve) => {
    historyRequested = resolve;
  });
  const reads = [];
  const row = {
    id,
    name: "Shipment review",
    cwd: "/work/reports",
    status: { type: "idle" },
    canAcceptDirectInput: true,
  };
  try {
    await fixture([id], ({ method, params, id: seq, peer }) => {
      connection = peer;
      const send = (result) => peer.send(JSON.stringify({ id: seq, result }));
      if (method === "thread/resume" || method === "thread/read")
        send({
          thread: row,
          initialTurnsPage: { data: [latest], nextCursor: "older" },
        });
      else if (method === "thread/turns/list" && params.cursor === "older") {
        reads.push(method);
        deliverEarlier = () => send({ data: [older], nextCursor: null });
        historyRequested();
      } else if (method === "web/preferences/get")
        send({
          diffLayout: phone ? "unified" : "split",
          diffWrap: false,
          palette: "github",
          colorScheme: "light",
        });
      else return false;
      return true;
    })(page);
    await page.goto(
      `${origin}/?thread=${id}&diff=&turn=recent&scope=turn#token=test`,
    );
    const group = (f) =>
      panel
        .locator(".diff-file")
        .filter({ has: page.getByRole("button", { name: f, exact: true }) });
    await group(paths[2]).waitFor();
    await historyRequest;
    await act(group(paths[1]).getByRole("checkbox"));
    await act(
      group(paths[2]).getByRole("button", { name: paths[2], exact: true }),
    );
    const choose = async (f) => {
      const t = page.locator("#diff-files-toggle");
      if (
        (await t.isVisible()) &&
        (await t.getAttribute("aria-expanded")) !== "true"
      )
        await act(t);
      await act(panel.locator(`button[data-path="${f}"]`));
    };
    await choose(paths[0]);
    async function show() {
      if (phone) {
        await options();
        await act(
          panel.getByRole("button", { name: "Find in changes", exact: true }),
        );
      } else await page.keyboard.press("Control+f");
      await query.waitFor();
    }
    await choose(paths[1]);
    const removedLine = group(paths[1]).locator(".diff-code.removed .diff-line-text").last();
    await removedLine.evaluate((line, text) => {
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      const start = line.textContent.indexOf(text), end = start + text.length;
      if (start < 0) throw new Error("Expected the literal query in the removed line");
      const range = new Range();
      let offset = 0, node;
      while ((node = walker.nextNode())) {
        const next = offset + node.length;
        if (offset <= start && start < next) range.setStart(node, start - offset);
        if (offset < end && end <= next) { range.setEnd(node, end - offset); break; }
        offset = next;
      }
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    }, needle);
    await show();
    assert.equal(await query.getAttribute("autocapitalize"), "none");
    assert.equal(await query.inputValue(), needle);
    await panel.getByText("1 of 2", { exact: true }).waitFor();
    await query.fill(needle.toLowerCase());
    async function hit(file, text, side, line, ordinal, focused = query) {
      await page.waitForFunction(
        ({ file, text, side, line, ordinal }) => {
          const range = CSS.highlights.get("diff-find")?.values().next().value,
            el = range?.startContainer?.parentElement;
          const row = el?.closest(".diff-code");
          return (
            range?.toString() === text &&
            row?.dataset[side] === String(line) &&
            el.closest(".diff-file")?.querySelector(".diff-file-toggle")
              ?.title === file &&
            document.getElementById("diff-find-count").textContent === ordinal
          );
        },
        { file, text, side, line, ordinal },
      );
      if (focused) assert(await focused.evaluate((n) => n === document.activeElement));
    }
    await hit(paths[1], needle, "oldLine", 12, "1 of 2");
    const renderedRow = await group(paths[1]).locator('[data-old-line="12"]').elementHandle();
    assert.equal(await group(paths[1]).getByRole("checkbox").isChecked(), true);
    const counter = await panel.locator("#diff-find-count").evaluateHandle((status) => status.firstChild);
    await query.press("Enter");
    await hit(paths[2], needle.toUpperCase(), "newLine", 30, "2 of 2");
    await query.fill(needle.toLowerCase());
    await hit(paths[2], needle.toUpperCase(), "newLine", 30, "2 of 2");
    await query.fill(needle);
    await hit(paths[2], needle.toUpperCase(), "newLine", 30, "2 of 2");
    assert(await counter.evaluate((text) => text.isConnected), "Match navigation replaced the count text");
    await counter.dispose();
    const edit = (diff) => connection.send(JSON.stringify({
      method: "turn/diff/updated",
      params: { threadId: id, turnId: latest.id, diff },
    }));
    const shippingPatch = patch(paths[2], "old()", `check${needle.toUpperCase()}()`);
    const originalLine = `check${needle.toUpperCase()}()`;
    const refreshed = `const label = "🌊"; ${originalLine}`;
    edit(latest.diff.replace(shippingPatch, patch(paths[2], "old()", refreshed)));
    await page.waitForFunction(text => [...document.querySelectorAll(".diff-line-text")]
      .some(line => line.textContent.includes(text)), refreshed);
    await hit(paths[2], needle.toUpperCase(), "newLine", 30, "2 of 2");
    const shifted = patch(paths[2], "old()", refreshed).replace("@@ -12 +30 @@", "@@ -12 +33 @@");
    edit(latest.diff.replace(shippingPatch, shifted));
    await hit(paths[2], needle.toUpperCase(), "newLine", 33, "2 of 2");
    edit(latest.diff.replace(shippingPatch, patch(paths[2], "old()", refreshed)));
    await hit(paths[2], needle.toUpperCase(), "newLine", 30, "2 of 2");
    edit(latest.diff);
    await hit(paths[2], needle.toUpperCase(), "newLine", 30, "2 of 2");
    await query.fill("key=");
    await hit(itemPath, "key=", "newLine", 5, "1 of 2");
    await query.press("Enter");
    await hit(itemPath, "key=", "newLine", 6, "2 of 2");
    connection.send(JSON.stringify({
      method: "item/fileChange/patchUpdated",
      params: { threadId: id, turnId: latest.id, itemId: "first-record",
        changes: [itemChange(5, "key=one"), itemChange(7, "key=plum")] },
    }));
    await hit(itemPath, "key=", "newLine", 6, "3 of 3");
    await query.fill(needle);
    await hit(paths[1], needle, "oldLine", 12, "1 of 2");
    await query.press("Enter");
    await hit(paths[2], needle.toUpperCase(), "newLine", 30, "2 of 2");
    const earlierHunk = `@@ -2 +3 @@\n-oldRule()\n+before${needle}()\n`;
    const ledgerPatch = patch(paths[1], `check${needle}()`, "validate()");
    const paired = `diff --git a/${paths[1]} b/${paths[1]}\n@@ -11,3 +29,3 @@\n-before\n-check${needle}()\n-last\n+before\n+validate()\n+last\n`;
    edit(latest.diff.replace(ledgerPatch, paired));
    await page.waitForFunction(row => !row.isConnected, renderedRow);
    await renderedRow.dispose();
    await query.press("Shift+Enter");
    await hit(paths[1], needle, "oldLine", 12, "1 of 2");
    await query.press("Enter");
    const extended = latest.diff.replace(shippingPatch, shippingPatch.replace("@@ -12", earlierHunk + "@@ -12"));
    edit(extended);
    await hit(paths[2], needle.toUpperCase(), "newLine", 30, "3 of 3");
    await query.press("Shift+Enter");
    await hit(paths[2], needle, "newLine", 3, "2 of 3");
    await query.press("Enter");
    edit(latest.diff);
    await hit(paths[2], needle.toUpperCase(), "newLine", 30, "2 of 2");
    await query.press("Shift+Enter");
    await hit(paths[1], needle, "oldLine", 12, "1 of 2");
    assert.equal(new URL(page.url()).searchParams.get("turn"), "recent");
    assert.equal(new URL(page.url()).searchParams.get("scope"), "turn");
    assert.equal(reads.length, 1);
    await query.press("Enter");
    await query.press("End");
    await page.keyboard.insertText("(");
    await hit(paths[2], `${needle.toUpperCase()}(`, "newLine", 30, "2 of 2");
    await page.keyboard.insertText("x");
    await panel.getByText("No matches", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => CSS.highlights.has("diff-find")), false);
    await query.press("Backspace");
    await hit(paths[2], `${needle.toUpperCase()}(`, "newLine", 30, "2 of 2");
    await query.press("Backspace");
    await hit(paths[2], needle.toUpperCase(), "newLine", 30, "2 of 2");
    await query.fill("");
    await query.fill(needle.toLowerCase());
    await hit(paths[1], needle, "oldLine", 12, "1 of 2");
    await query.fill("LedgerZSX");
    await panel.getByText("No matches", { exact: true }).waitFor();
    const matchCase = panel.getByRole("checkbox", { name: "Match case", exact: true });
    const wholeWords = panel.getByRole("checkbox", { name: "Whole words", exact: true });
    const perFile = panel.getByRole("checkbox", { name: "One match per file" });
    const nextFile = panel.getByRole("button", { name: "Next matching file", exact: true });
    const prevFile = panel.getByRole("button", { name: "Previous matching file", exact: true });
    const lineScope = panel.getByRole("combobox", { name: "Lines to search" });
    const searchLines = async (label) => {
      await lineScope.focus();
      await lineScope.selectOption({ label });
    };
    const toggle = async (option) => {
      if (phone) await option.tap();
      else await option.press("Space");
      await option.focus();
    };
    assert.equal(await matchCase.isChecked(), false);
    assert.equal(await wholeWords.isChecked(), false);
    assert.equal(await lineScope.inputValue(), "all");
    await query.fill("fee=");
    await query.press("Enter");
    await query.fill("fee=0");
    await hit("second.txt", "fee=0", "oldLine", 12, "2 of 3");
    await query.fill("fee=");
    await query.press("Enter");
    await query.fill("fee=00");
    await panel.getByText("No matches", { exact: true }).waitFor();
    await query.fill("fee=0");
    await hit("rates.txt", "FEE=0", "newLine", 12, "3 of 3");
    await query.fill("fee=");
    await query.press("Enter");
    await query.fill("fee=0");
    await hit("second.txt", "Fee=0", "oldLine", 12, "1 of 3");
    await query.fill("t");
    await searchLines("Added lines");
    await toggle(perFile);
    await query.press("Enter");
    await hit(paths[1], "t", "newLine", 30, "2 of 4 files · raw patches skipped");
    await searchLines("Removed lines");
    await hit("rates.txt", "t", "oldLine", 9, "2 of 2 files · raw patches skipped", lineScope);
    await toggle(perFile);
    await searchLines("All lines");
    await query.fill("surcharge");
    await panel.getByText("1 of 6", { exact: true }).waitFor();
    await query.press("Shift+Enter");
    await query.press("Shift+Enter");
    await hit("rates.txt", "surcharge", "newLine", 12, "5 of 6");
    await toggle(matchCase);
    await hit("rates.txt", "surcharge", "newLine", 12, "4 of 5", matchCase);
    await toggle(wholeWords);
    await hit("rates.txt", "surcharge", "newLine", 12, "2 of 3", wholeWords);
    await searchLines("Changed lines");
    await hit("rates.txt", "surcharge", "newLine", 12, "2 of 2 · raw patches skipped", lineScope);
    await matchCase.press("Enter");
    await hit("rates.txt", "surcharge", "oldLine", 9, "1 of 2 · raw patches skipped", matchCase);
    await matchCase.press("Shift+Enter");
    await hit("rates.txt", "surcharge", "newLine", 12, "2 of 2 · raw patches skipped", matchCase);
    await toggle(matchCase);
    await hit("rates.txt", "surcharge", "newLine", 12, "3 of 3 · raw patches skipped", matchCase);
    await searchLines("Added lines");
    await hit("rates.txt", "surcharge", "newLine", 12, "2 of 2 · raw patches skipped", lineScope);
    await query.press("Shift+Enter");
    await hit("rates.txt", "SURCHARGE", "newLine", 11, "1 of 2 · raw patches skipped");
    await searchLines("Removed lines");
    await hit("rates.txt", "surcharge", "oldLine", 9, "1 of 1 · raw patches skipped", lineScope);
    edit(latest.diff.replace("-surcharge retired", "-surcharge surcharge"));
    await hit("rates.txt", "surcharge", "oldLine", 9, "1 of 2 · raw patches skipped", lineScope);
    edit(latest.diff);
    await hit("rates.txt", "surcharge", "oldLine", 9, "1 of 1 · raw patches skipped", lineScope);
    await searchLines("Changed lines");
    await hit("rates.txt", "surcharge", "oldLine", 9, "1 of 3 · raw patches skipped", lineScope);
    await query.press("Enter");
    await hit("rates.txt", "SURCHARGE", "newLine", 11, "2 of 3 · raw patches skipped");
    await toggle(matchCase);
    await hit("rates.txt", "surcharge", "newLine", 12, "2 of 2 · raw patches skipped", matchCase);
    await query.fill("SurCharge");
    await panel.getByText("No matches · raw patches skipped", { exact: true }).waitFor();
    assert(await panel.locator("#diff-find-next").isDisabled());
    assert.equal(await page.evaluate(() => CSS.highlights.has("diff-find")), false);
    await query.press("Escape");
    await query.waitFor({ state: "hidden" });
    assert(await panel.isVisible());
    await choose(paths[0]);
    await show();
    assert.equal(await query.inputValue(), "");
    assert.equal(await matchCase.isChecked(), false);
    assert.equal(await wholeWords.isChecked(), false);
    assert.equal(await lineScope.inputValue(), "all");
    await query.fill(statement);
    await hit(paths[0], statement, "newLine", 30, "1 of 1");
    const clipped = await page.evaluate(() => {
      const [range] = CSS.highlights.get("diff-find");
      const box = range.startContainer.parentElement.closest("pre");
      const right =
        box.getBoundingClientRect().left + box.clientLeft + box.clientWidth;
      const first = range.getClientRects()[0];
      box.scrollLeft += first.right - right + 10;
      return (
        range.getClientRects().length > 1 &&
        range.getBoundingClientRect().right > right
      );
    });
    assert(clipped, "The end of the match should start outside the patch");
    await query.press("Enter");
    const visible = await page.evaluate(() => {
      const [range] = CSS.highlights.get("diff-find");
      const box = range.startContainer.parentElement.closest("pre");
      const left = box.getBoundingClientRect().left + box.clientLeft;
      const hit = range.getBoundingClientRect();
      return hit.left >= left - 1 && hit.right <= left + box.clientWidth + 1;
    });
    assert(
      visible,
      "Find clipped the part of the phrase after the inline change",
    );
    await toggle(matchCase);
    await query.fill(longQuery);
    await hit(longFile, longQuery, "oldLine", 12, "1 of 1");
    await toggle(matchCase);
    await hit(longFile, longQuery, "oldLine", 12, "1 of 2", matchCase);
    await query.press("Enter");
    await hit(longFile, longQuery.toLowerCase(), "newLine", 30, "2 of 2");
    await query.fill("AbCdEf");
    await hit(longFile, "AbCdEf", "oldLine", 12, "1 of 1000+");
    await query.press("Shift+Enter");
    await hit(longFile, "AbCdEf", "oldLine", 12, "1000 of 1000+");
    await query.fill("bCdEf");
    await hit(longFile, "bCdEf", "oldLine", 12, "1000 of 1000+");
    await query.fill("AbCdEfAbCdEf");
    await hit(longFile, "AbCdEfAbCdEf", "oldLine", 12, "500 of 1000+");
    await query.fill("AbCdEf");
    await toggle(perFile);
    await hit(longFile, "AbCdEf", "oldLine", 12, "1 of 2 files", perFile);
    if (phone) {
      const original = page.viewportSize();
      await page.setViewportSize({ width: 320, height: 400 });
      const [prevBox, nextBox, closeBox] = await Promise.all(
        [prevFile, nextFile, panel.getByRole("button", { name: "Close find" })].map(el => el.boundingBox()),
      );
      assert.equal(prevBox.y, nextBox.y);
      assert.equal(prevBox.y, closeBox.y);
      assert((await panel.locator("#diff-details").boundingBox()).height >= 2 * nextBox.height);
      await page.setViewportSize(original);
    }
    edit(latest.diff.replace("Before AbCdEf", "before-check").replace("After abcdef", "after-check"));
    await hit(longFile, "AbCdEf", "oldLine", 12, "1 of 1 file", perFile);
    edit(latest.diff);
    await hit(longFile, "AbCdEf", "oldLine", 12, "1 of 2 files", perFile);
    await act(nextFile);
    await hit("second.txt", "AbCdEf", "oldLine", 12, "2 of 2 files", null);
    await query.fill("bCdEf");
    await hit("second.txt", "bCdEf", "oldLine", 12, "2 of 2 files");
    await query.fill("AbCdEf");
    await query.press("Enter");
    await hit(longFile, "AbCdEf", "oldLine", 12, "1 of 2 files");
    await act(prevFile);
    await hit("second.txt", "AbCdEf", "oldLine", 12, "2 of 2 files", null);
    await query.fill("or");
    await hit(paths[0], "or", "oldLine", 12, "1 of 2 files");
    await query.press("Shift+Enter");
    await hit("second.txt", "or", "oldLine", 12, "2 of 2 files");
    await query.fill("AbCdEf");
    await hit(longFile, "AbCdEf", "oldLine", 12, "1 of 2 files");
    await searchLines("Added lines");
    await hit(longFile, "abcdef", "newLine", 30, "1 of 2 files · raw patches skipped", lineScope);
    await toggle(perFile);
    await hit(longFile, "abcdef", "newLine", 30, "1 of 1000+", perFile);
    const fileScope = panel.getByRole("combobox", { name: "Files to search" });
    const pathFilter = panel.getByRole("searchbox", { name: "Filter changed files" });
    const kind = panel.getByRole("combobox", { name: "Change type" });
    const fileMenu = page.locator("#diff-files-toggle");
    async function openFiles() {
      if (await fileMenu.isVisible() && await fileMenu.getAttribute("aria-expanded") !== "true")
        await act(fileMenu);
    }
    assert.equal(await fileScope.inputValue(), "all");
    await toggle(perFile);
    await fileScope.selectOption("filtered");
    await openFiles();
    await pathFilter.fill("second");
    await panel.getByText("1 of 1 file", { exact: true }).waitFor();
    assert(await pathFilter.evaluate(node => document.activeElement === node));
    await kind.selectOption("add");
    await panel.getByText("No matches", { exact: true }).waitFor();
    assert(await panel.locator("#diff-find-next").isDisabled());
    await kind.selectOption("update");
    await panel.getByText("1 of 1 file", { exact: true }).waitFor();
    assert(await nextFile.isEnabled() && await prevFile.isEnabled(), "A lone offscreen file must be reachable");
    if (await fileMenu.isVisible()) await act(fileMenu);
    await query.press("Enter");
    await hit("second.txt", "abcdef", "newLine", 30, "1 of 1 file");
    assert(await nextFile.isDisabled() && await prevFile.isDisabled());
    const viewed = group("second.txt").getByRole("checkbox");
    await act(viewed);
    await panel.getByText("1 of 1 file", { exact: true }).waitFor();
    await fileScope.selectOption({ label: "Remaining files" });
    await panel.getByText("No matches", { exact: true }).waitFor();
    assert(await nextFile.isDisabled() && await prevFile.isDisabled());
    await act(viewed);
    await hit("second.txt", "abcdef", "newLine", 30, "1 of 1 file", null);
    await act(viewed);
    await panel.getByText("No matches", { exact: true }).waitFor();
    await openFiles();
    await pathFilter.fill("identifiers");
    await panel.getByText("1 of 1 file", { exact: true }).waitFor();
    assert(await pathFilter.evaluate(node => document.activeElement === node));
    await kind.selectOption("add");
    await panel.getByText("No matches", { exact: true }).waitFor();
    await kind.selectOption("update");
    if (await fileMenu.isVisible()) await act(fileMenu);
    await query.press("Shift+Enter");
    await hit(longFile, "abcdef", "newLine", 30, "1 of 1 file");
    await openFiles();
    await pathFilter.fill("second");
    await panel.getByText("No matches", { exact: true }).waitFor();
    edit(latest.diff.replace("After abcdef", "After abcdef updated"));
    await panel.getByText("1 of 1 file", { exact: true }).waitFor();
    if (await fileMenu.isVisible()) await act(fileMenu);
    await query.press("Enter");
    await hit("second.txt", "abcdef", "newLine", 30, "1 of 1 file");
    assert.equal(await viewed.isChecked(), false);
    edit(latest.diff);
    await fileScope.selectOption("filtered");
    await toggle(perFile);
    await openFiles();
    await pathFilter.fill("identifiers");
    await panel.getByText("1 of 1000+", { exact: true }).waitFor();
    if (await fileMenu.isVisible()) await act(fileMenu);
    await fileScope.focus();
    await fileScope.selectOption("current");
    await hit("second.txt", "abcdef", "newLine", 30, "1 of 1", fileScope);
    await openFiles();
    await pathFilter.fill("");
    await kind.selectOption("");
    if (await fileMenu.isVisible()) await act(fileMenu);
    await searchLines("Removed lines");
    await hit("second.txt", "AbCdEf", "oldLine", 12, "1 of 1", lineScope);
    await toggle(perFile);
    await hit("second.txt", "AbCdEf", "oldLine", 12, "1 of 1 file", perFile);
    assert(await nextFile.isDisabled() && await prevFile.isDisabled());
    await choose(paths[1]);
    await panel.getByText("No matches", { exact: true }).waitFor();
    await choose("second.txt");
    await hit("second.txt", "AbCdEf", "oldLine", 12, "1 of 1 file", null);
    await toggle(perFile);
    await openFiles();
    await act(page.locator("#diff-this-turn"));
    assert(await fileScope.locator('option[value="current"]').isDisabled());
    assert.equal(await fileScope.inputValue(), "all");
    await panel.getByText("1 of 1000+", { exact: true }).waitFor();
    await query.press("Escape");
    const menu = page.locator("#diff-files-toggle");
    if (
      (await menu.isVisible()) &&
      (await menu.getAttribute("aria-expanded")) !== "true"
    )
      await act(menu);
    await act(page.locator("#diff-all"));
    await show();
    assert(!(await perFile.isChecked()));
    assert(await panel.getByRole("button", {name: "Next match", exact: true}).isVisible());
    await query.fill(needle.toUpperCase());
    await panel.getByText("1 of 2 in loaded changes", { exact: true }).waitFor();
    await toggle(perFile);
    await panel.getByText("1 of 2 files in loaded changes", { exact: true }).waitFor();
    assert.equal(await fileScope.inputValue(), "all");
    await fileScope.selectOption("filtered");
    await openFiles();
    await pathFilter.fill("old.ts");
    await panel.getByText("No matches in loaded changes", { exact: true }).waitFor();
    assert.equal(reads.length, 1);
    deliverEarlier();
    await panel.getByText("1 of 1 file", { exact: true }).waitFor();
    await pathFilter.fill("");
    await page.waitForFunction(() =>
      / of 3 files$/.test(document.querySelector("#diff-find-count").textContent),
    );
    await pathFilter.fill(paths[1]);
    if (await fileMenu.isVisible()) await act(fileMenu);
    await fileScope.focus();
    await fileScope.selectOption("remaining");
    await hit(paths[1], needle, "oldLine", 12, "1 of 1 file", fileScope);
    await openFiles();
    await pathFilter.fill("rules/");
    await panel.getByText("1 of 2 files", { exact: true }).waitFor();
    if (await fileMenu.isVisible()) await act(fileMenu);
    await act(group(paths[1]).getByRole("checkbox"));
    await panel.getByText("1 of 1 file", { exact: true }).waitFor();
    assert(await nextFile.isEnabled(), "The remaining match can be revealed in the full diff");
    await query.press("Enter");
    await hit(paths[2], needle.toUpperCase(), "newLine", 30, "1 of 1 file");
    assert(await nextFile.isDisabled());
    const laterMatch = shippingPatch.replace("@@ -12 +30 @@", "@@ -12 +30,81 @@")
      .replace("+check", "+another line\n".repeat(80) + "+check");
    edit(latest.diff.replace(shippingPatch, laterMatch));
    await hit(paths[2], needle.toUpperCase(), "newLine", 110, "1 of 1 file");
    const matchInView = () => page.evaluate(() => {
      const [range] = CSS.highlights.get("diff-find");
      const match = range.getBoundingClientRect();
      const pane = document.getElementById("diff-details").getBoundingClientRect();
      return match.top >= pane.top && match.bottom <= pane.bottom;
    });
    assert.equal(await matchInView(), false);
    await query.press("Enter");
    assert(await matchInView(), "Enter reveals a match moved by a new patch for the same file");
    assert(await nextFile.isDisabled());
    assert.equal(reads.length, 1);
    assert.equal(new URL(page.url()).searchParams.has("query"), false);
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const phone of [false, true]) await check(browser, phone);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
