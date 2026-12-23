const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { download } = require("./file-preview.browser.cjs");
const { fixture, origin } = require("./row-actions.browser.cjs");

const thread = "00000000-0000-4000-8000-000000000093";
const initial = 128 * 1024;
const maximum = 1024 * 1024;

async function verify(browser, touch) {
  const context = await browser.newContext({
    viewport: { width: touch ? 320 : 1040, height: 780 },
    isMobile: touch, hasTouch: touch, reducedMotion: "reduce",
  });
  try {
    const name = touch ? "counts.tsv" : "counts.csv", sep = touch ? "\t" : ",";
    const rows = Array.from({ length: 83 }, (_, row) =>
      Array.from({ length: 30 }, (_, col) => `field ${col + 1} of record ${row + 1}`));
    rows[0][2] = "  ";
    rows[0][3] = '"Surface\r\ntemperature"';
    rows[0][26] = rows[0][27] = "Region";
    rows[0].pop();
    rows[1][0] = "";
    rows[1][1] = `"north${sep}west\r\n""coast"""`;
    rows[1][2] = rows[1][27] = "";
    rows[2] = ["short"];
    rows[3] = [""];
    rows[4].push("");
    rows[5][26] = "coast coast";
    rows[82][29] = "Southernmost pier 🌊";
    let text = rows.map(row => row.join(sep)).join("\r\n");
    const limits = [];
    let watch;
    await fixture([thread], ({ id, method, params, peer }) => {
      if (method !== "web/filePreview/watch") return;
      watch = { peer, id: params.watchId };
      peer.send(JSON.stringify({ id, result: {} }));
      return true;
    })(context);
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async value => { window.copiedCell = value; } },
      });
    });
    await context.route("**/local-file/preview", async route => {
      const limit = Number(route.request().headers()["x-codex-preview-text-bytes"]);
      limits.push(limit);
      await route.fulfill({ json: {
        kind: "text", name, path: `/project/${name}`, size: text.length,
        text: text.slice(0, limit), truncated: text.length > limit,
        textPreviewBytes: limit, maxTextPreviewBytes: maximum, textPreviewPosition: "start",
      } });
    });
    const page = await context.newPage();
    const panel = page.locator("#file-preview");
    const pane = page.locator("#file-preview-content");
    const form = page.locator("#file-preview-line-form");
    const input = form.getByRole("textbox", { name: "Cell", exact: true });
    const error = page.locator("#file-preview-line-error");
    const notice = page.locator("#file-preview-notice-text");
    const marked = pane.locator("td[data-cell-target]");
    const wrap = page.locator("#file-preview-wrap");
    const hit = locator => touch ? locator.tap() : locator.click();
    const url = new URL(origin);
    url.search = new URLSearchParams({ thread, file: `/project/${name}` });
    url.hash = "token=fixture";
    async function openGoTo() {
      if (touch) await hit(page.locator("#file-preview-goto"));
      else await page.keyboard.press("Control+g");
      await input.waitFor();
      assert(await input.evaluate(el => el === document.activeElement));
    }
    async function submit(cell) {
      await input.fill(cell);
      await input.press("Enter");
    }
    async function expectCell(cell, value) {
      const target = pane.locator(`td[data-cell-target="${cell}"]`);
      await target.waitFor();
      assert.equal(await marked.count(), 1);
      assert.equal(await target.textContent(), value);
      assert(await target.evaluate(el => el === document.activeElement));
      assert.equal(await target.getAttribute("aria-description"), `Cell ${cell}`);
      await page.waitForURL(url => url.searchParams.get("cell") === cell);
    }
    async function tabTo(control, key = "Shift+Tab") {
      const stops = [];
      const controls = await page.locator("button, a, input, select, textarea, [tabindex]").count();
      while (!await control.evaluate(el => el === document.activeElement)) {
        const id = await page.evaluate(() => document.activeElement.id);
        assert(stops.length <= controls, `Focus cycled through ${stops}`);
        stops.push(id);
        await page.keyboard.press(key);
      }
      return stops;
    }
    async function expectLink(cell, key) {
      const copy = page.locator("#file-preview-copy-link");
      if (cell) await page.locator(`#file-preview-copy-link[aria-description="Copy link to cell ${cell}"]`).waitFor();
      await page.evaluate(() => { delete window.copiedCell; });
      if (key) {
        const stops = await tabTo(copy, key);
        assert(stops.includes(key === "Tab" ? "file-preview-close" : "file-preview-query"));
        await page.keyboard.press("Enter");
      } else await hit(copy);
      await page.waitForFunction(() => window.copiedCell);
      const link = new URL(await page.evaluate(() => window.copiedCell));
      assert.equal(link.searchParams.get("cell"), cell);
      assert.equal(link.searchParams.get("view"), "file");
      assert.equal(link.searchParams.get("previewBytes"), new URL(page.url()).searchParams.get("previewBytes"));
      assert.equal(link.hash, "");
      return link;
    }
    async function expectPopout(cell) {
      const popped = context.waitForEvent("page");
      await hit(page.locator("#file-preview-popout"));
      const other = await popped;
      await other.locator(`td[data-cell-target="${cell}"]`).waitFor();
      assert.equal(new URL(other.url()).searchParams.get("cell"), cell);
      await other.close();
    }
    await page.goto(url.href);
    await pane.getByRole("table", { name }).waitFor();
    const original = await pane.getByRole("table").elementHandle();
    if (await wrap.getAttribute("aria-pressed") !== "true") await hit(wrap);
    for (const [cell, value] of [["a1", rows[0][0]], ["B2", `north${sep}west\r\n"coast"`],
        ["C2", ""], ["AB2", ""], ["A4", ""], ["  ad83  ", rows[82][29]]]) {
      await openGoTo();
      await submit(cell);
      await expectCell(cell.trim().toUpperCase(), value);
    }
    assert(await original.evaluate(table => table.isConnected));
    assert(await marked.evaluate(el => {
      const cell = el.getBoundingClientRect();
      const pane = el.closest("#file-preview-content").getBoundingClientRect();
      const scroll = el.closest(".table-scroll").getBoundingClientRect();
      const style = getComputedStyle(el), lineHeight = parseFloat(style.lineHeight);
      return style.outlineStyle === "solid" && cell.height < lineHeight * 2 &&
        el.closest(".table-scroll").scrollLeft > 0 &&
        cell.top >= pane.top - 1 && cell.bottom <= pane.bottom + 1 &&
        cell.left >= scroll.left - 1 && cell.right <= scroll.right + 1;
    }));
    const urlAtCell = page.url();
    await openGoTo();
    for (const [input, message] of [["A0", "Enter a cell"], ["B3", "Record 3 has 1 field."],
        ["A84", "outside this table"]]) {
      await submit(input);
      await error.filter({ hasText: message }).waitFor();
      assert.equal(page.url(), urlAtCell);
      assert.equal(await marked.getAttribute("data-cell-target"), "AD83");
    }
    assert.equal(await input.getAttribute("aria-invalid"), "true");
    await input.press("Escape");
    await expectLink("AD83");
    await expectPopout("AD83");
    await page.goBack();
    await expectCell("A4", "");
    const beforeSteps = limits.length;
    for (const [key, cell, value] of [
      ["ArrowLeft", "A4", ""], ["ArrowUp", "A3", "short"], ["ArrowUp", "A2", ""],
      ["ArrowRight", "B2", `north${sep}west\r\n"coast"`], ["ArrowRight", "C2", ""],
      ["ArrowDown", "C5", rows[4][2]], ["ArrowUp", "C2", ""], ["ArrowUp", "C1", rows[0][2]],
      ["ArrowUp", "C1", rows[0][2]],
      ["End", "AC1", rows[0][28]], ["Home", "A1", rows[0][0]],
      ["Control+End", "AD83", rows[82][29]], ["Meta+Home", "A1", rows[0][0]],
      ["ArrowRight", "B1", rows[0][1]], ["ArrowRight", "C1", rows[0][2]],
    ]) {
      await page.keyboard.press(key);
      assert.equal(await marked.getAttribute("data-cell-target"), cell, key);
      await expectCell(cell, value);
    }
    for (const key of ["Control+ArrowDown", "Shift+End", "Shift+ArrowRight"]) {
      await page.keyboard.press(key);
      assert.equal(await marked.getAttribute("data-cell-target"), "C1", key);
    }
    for (const key of ["ArrowLeft", "Control+End"]) {
      await marked.evaluate(cell => getSelection().selectAllChildren(cell));
      await page.keyboard.press(key);
      assert.equal(await marked.getAttribute("data-cell-target"), "C1", key);
    }
    await page.evaluate(() => getSelection().removeAllRanges());
    assert.equal(limits.length, beforeSteps);
    await expectLink("C1");
    await page.goBack();
    await expectCell("AB2", "");
    await page.goForward();
    await expectCell("C1", rows[0][2]);
    await page.goForward();
    await expectCell("AD83", rows[82][29]);
    await openGoTo();
    await submit("AC83");
    await expectCell("AC83", rows[82][28]);
    await page.keyboard.press("ArrowRight");
    await expectCell("AD83", rows[82][29]);
    // Both entries now link to AD83. Traverse before the next cell reaches the address bar.
    const cells = await marked.evaluate(async field => {
      const traversed = new Promise(resolve => window.addEventListener("popstate", resolve, { once: true }));
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
      const pending = document.activeElement.dataset.cellTarget;
      history.back();
      await traversed;
      return [pending, document.activeElement.dataset.cellTarget];
    });
    assert.deepEqual(cells, ["AC83", "AD83"]);
    await expectCell("AD83", rows[82][29]);
    const find = page.locator("#file-preview-find"), query = page.locator("#file-preview-query");
    const count = page.locator("#file-preview-find-count");
    const column = panel.getByRole("combobox", { name: "Search column" });
    const downloadRows = panel.getByRole("button", { name: /^Download matching rows/ });
    async function expectDownload(expected, limited = false) {
      const label = "Download matching rows" + (limited ? " in preview" : "");
      const button = panel.getByRole("button", { name: label, exact: true });
      await download(page, () => hit(button), name.replace(".", limited ? "-preview-matches." : "-matches."), expected);
    }
    const reads = limits.length;
    await hit(find);
    assert(await downloadRows.isDisabled());
    for (const [value, label] of [
      ["3", "Column C"], ["4", "Surface temperature (D)"], ["27", "Region (AA)"],
      ["28", "Region (AB)"], ["30", "Column AD"],
    ]) assert.equal(await column.getByRole("option", { name: label, exact: true }).getAttribute("value"), value);
    if (!touch) {
      await column.press("r");
      assert.equal(await column.inputValue(), "27");
      await column.selectOption("");
    }
    await query.fill("coast");
    assert.equal(await column.inputValue(), "");
    assert.equal(await count.textContent(), "1 of 3 · B2");
    await expectDownload(rows[1].join(sep) + "\r\n" + rows[5].join(sep) + "\r\n");
    await expectLink("B2");
    await query.press("Enter");
    assert.equal(await count.textContent(), "2 of 3 · AA6");
    await query.press("Enter");
    assert.equal(await count.textContent(), "3 of 3 · AA6");
    const perRow = panel.getByRole("checkbox", { name: "One match per row", exact: true });
    await hit(perRow);
    assert.equal(await count.textContent(), "2 of 2 rows · AA6");
    await query.fill("coas");
    assert.equal(await count.textContent(), "2 of 2 rows · AA6");
    await query.press("Enter");
    assert.equal(await count.textContent(), "1 of 2 rows · B2");
    await query.press("Shift+Enter");
    await expectLink("AA6");
    await expectDownload(rows[1].join(sep) + "\r\n" + rows[5].join(sep) + "\r\n");
    await hit(perRow);
    await query.fill("coast");
    assert.equal(await count.textContent(), "2 of 3 · AA6");
    await query.press("Enter");
    assert.equal(page.url(), urlAtCell);
    assert.equal(await marked.getAttribute("data-cell-target"), "AD83");
    assert.equal(limits.length, reads);
    await expectPopout("AA6");
    const secondRow = pane.getByRole("row").nth(1);
    const selectedField = secondRow.getByRole("cell").nth(1);
    const selectField = () => selectedField.evaluate((field, touch) => {
      field.closest("#file-preview-content").focus({ preventScroll: true });
      if (touch) getSelection().selectAllChildren(field);
      else getSelection().setBaseAndExtent(field.firstChild, field.firstChild.length, field.firstChild, 1);
    }, touch);
    await selectField();
    const link = await expectLink("B2", touch ? undefined : "Shift+Tab");
    if (!touch) {
      await selectField();
      assert.equal((await expectLink("B2", "Tab")).href, link.href);
    }
    assert.equal(page.url(), urlAtCell);
    assert.equal(await count.textContent(), "3 of 3 · AA6");
    const shared = await context.newPage();
    await shared.goto(url.href);
    await shared.getByRole("table", { name }).waitFor();
    await shared.goto(link.href);
    const linked = shared.locator('td[data-cell-target="B2"]');
    await linked.waitFor();
    assert.equal(await linked.textContent(), await selectedField.textContent());
    await shared.close();

    await secondRow.evaluate(row => {
      getSelection().setBaseAndExtent(row.cells[1].firstChild, 1, row.cells[3].firstChild, 1);
    });
    await hit(page.locator("#file-preview-copy-link"));
    await panel.getByRole("alert").filter({ hasText: "Select text in one cell" }).waitFor();
    assert.equal(await page.evaluate(() => window.copiedCell), link.href);
    if (!touch) {
      await selectField();
      await page.keyboard.press("Tab");
      await selectedField.click();
    }
    await page.evaluate(() => getSelection().removeAllRanges());
    await expectLink("AA6");
    if (!touch) {
      await selectField();
      await tabTo(query);
    }
    await query.fill("no such field");
    assert.equal(await count.textContent(), "No matches");
    assert(await downloadRows.isDisabled());
    await expectLink("AD83", touch ? undefined : "Shift+Tab");
    await query.fill("coast");
    if (!touch) await tabTo(column, "Tab");
    assert(await column.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.width >= 44 && rect.height >= 44 && rect.left >= 0 && rect.right <= innerWidth;
    }));
    await column.selectOption({ label: "Region (AA)" });
    assert.equal(await count.textContent(), "1 of 2 · AA6");
    await hit(perRow);
    assert.equal(await count.textContent(), "1 of 1 row · AA6");
    await expectDownload(rows[5].join(sep) + "\r\n");
    await hit(perRow);
    await query.press("Shift+Enter");
    assert.equal(await count.textContent(), "2 of 2 · AA6");
    await expectLink("AA6");
    await column.selectOption("");
    assert.equal(await count.textContent(), "3 of 3 · AA6");
    await column.selectOption({ label: "Column C" });
    assert.equal(await count.textContent(), "No matches");
    await column.selectOption({ label: "Region (AA)" });
    assert.equal(await count.textContent(), "2 of 2 · AA6");
    await column.selectOption("2");
    assert.equal(await count.textContent(), "1 of 1 · B2");

    await query.fill("field");
    await query.press("Shift+Enter");
    assert.match(await count.textContent(), / · B83$/);
    await hit(perRow);
    await column.selectOption("1");
    assert.match(await count.textContent(), / rows · A83$/);
    await hit(perRow);
    await column.selectOption("2");
    assert.match(await count.textContent(), / · B83$/);
    await column.selectOption("1");
    assert.match(await count.textContent(), /^1 of \d+ · A1$/);
    await column.selectOption("2");
    await query.fill("Coast");
    await panel.getByLabel("Match case").check();
    assert.equal(await count.textContent(), "No matches");
    await panel.getByLabel("Match case").uncheck();
    await panel.getByLabel("Whole words").check();
    assert.equal(await count.textContent(), "1 of 1 · B2");
    await query.fill(`north${sep}west`);
    assert.equal(await count.textContent(), "1 of 1 · B2");
    await expectLink("B2");
    await query.press("Escape");
    await expectLink("AD83");
    await pane.getByRole("cell", { name: "coast coast", exact: true }).evaluate(cell => {
      const text = cell.firstChild;
      getSelection().setBaseAndExtent(text, text.data.lastIndexOf("coast"), text, text.length);
    });
    await hit(find);
    assert.equal(await query.inputValue(), "coast");
    assert.equal(await count.textContent(), "3 of 3 · AA6");
    assert.equal(await column.inputValue(), "");
    await query.press("Escape");
    await hit(panel.getByRole("button", { name: "Source", exact: true }));
    await pane.locator("pre.preview-source").waitFor();
    assert(!new URL(page.url()).searchParams.has("cell"));
    await hit(page.locator("#file-preview-goto"));
    assert(await page.locator("#file-preview-goto-cell").isHidden());
    await page.locator("#file-preview-line-input").press("Escape");
    await hit(find);
    assert(await column.isHidden());
    assert(await downloadRows.isHidden());
    await query.fill("coast");
    assert.equal(await count.textContent(), "1 of 3");
    const lines = panel.getByRole("button", { name: "Download matching lines", exact: true });
    await download(page, () => hit(lines), name + "-matches.txt",
      rows[1].join(sep).split("\r\n")[1] + "\r\n" + rows[5].join(sep) + "\r\n");
    await expectLink(null);
    await query.press("Escape");

    text = `"coast ${"x".repeat(initial)}"\r\n`;
    await page.reload();
    await pane.getByText("No complete records in this preview.", { exact: true }).waitFor();
    await hit(find);
    await query.fill("records");
    assert.equal(await count.textContent(), "No matches in preview");
    await hit(perRow);
    assert.equal(await count.textContent(), "No matching rows in preview");
    assert(await downloadRows.isDisabled());
    await query.fill("coast");
    await hit(page.locator("#file-preview-find-more"));
    await count.getByText("1 of 1 row · A1", { exact: true }).waitFor();
    assert.equal(await column.locator('[value="1"]').textContent(), "coast " + "x".repeat(25) + "… (A)");
    await expectDownload(text);
    await query.press("Escape");

    text = `coast${sep}label\r\nother${sep}"${"x".repeat(initial)}\r\ncoast"`;
    await page.goto(url.href);
    await pane.getByRole("table").waitFor();
    await hit(find);
    await query.fill("coast");
    await hit(perRow);
    assert.equal(await count.textContent(), "1 of 1 row in preview · A1");
    await expectDownload(`coast${sep}label\r\n`, true);
    await column.selectOption({ label: "label (B)" });
    assert.equal(await count.textContent(), "No matching rows in preview");
    await hit(perRow);
    assert.equal(await count.textContent(), "No matches in preview");
    assert(await downloadRows.isDisabled());
    await hit(page.locator("#file-preview-find-more"));
    await count.getByText("1 of 1 · B2", { exact: true }).waitFor();
    await expectDownload(text.slice(text.indexOf("\r\n") + 2));
    await expectLink("B2");
    text = `coast${sep}City\r\nother${sep}coast`;
    watch.peer.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId: watch.id } }));
    await pane.getByRole("cell", { name: "City", exact: true }).waitFor();
    assert.equal(await column.locator(":checked").textContent(), "City (B)");
    assert.equal(await count.textContent(), "1 of 1 · B2");
    text = "coast";
    watch.peer.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId: watch.id } }));
    await count.getByText("No matches", { exact: true }).waitFor();
    assert.equal(await column.locator(":checked").textContent(), "Column B (unavailable)");
    text = `coast${sep}coast`;
    watch.peer.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId: watch.id } }));
    await count.getByText("1 of 1 · B1", { exact: true }).waitFor();
    assert.equal(await column.locator(":checked").textContent(), "coast (B)");
    await expectDownload(text);
    await hit(panel.getByRole("button", { name: "Source", exact: true }));
    assert(await column.isHidden());
    assert.equal(await count.textContent(), "1 of 2");
    await hit(panel.getByRole("button", { name: "Table", exact: true }));
    assert.equal(await column.inputValue(), "");
    assert.equal(await count.textContent(), "1 of 2 · A1");

    text = `first\r\n"${"x".repeat(initial)}\r\ny"${sep}expanded\r\nlast`;
    await page.goto(url.href);
    await pane.getByRole("table").waitFor();
    const before = limits.length;
    await openGoTo();
    await submit("B2");
    await expectCell("B2", "expanded");
    assert(limits.slice(before).includes(maximum));
    assert.equal(new URL(page.url()).searchParams.get("previewBytes"), String(maximum));
    text = `first\r\n"${"x".repeat(maximum)}\r\ny"${sep}outside\r\n`;
    url.searchParams.set("cell", "B2");
    await page.goto(url.href);
    await page.waitForURL(next => next.searchParams.get("previewBytes") === String(maximum));
    await notice.filter({ hasText: "outside the complete records" }).waitFor();
    assert.equal(await marked.count(), 0);
    text = `header\r\nleft${sep}now visible`;
    watch.peer.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId: watch.id } }));
    await marked.filter({ hasText: "now visible" }).waitFor();
    text = "header\r\nshort";
    watch.peer.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId: watch.id } }));
    await notice.filter({ hasText: "Record 2 has 1 field." }).waitFor();
    assert.equal(await marked.count(), 0);
    assert.equal(new URL(page.url()).searchParams.get("cell"), "B2");
    text = 'name\r\n"unclosed';
    await page.goto(url.href);
    await notice.filter({ hasText: "Unclosed quoted field." }).waitFor();
    assert.match(await notice.textContent(), /Cell B2 is unavailable/);
    assert.equal(await marked.count(), 0);
    text = `header\r\nleft${sep}repaired`;
    watch.peer.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId: watch.id } }));
    await marked.filter({ hasText: "repaired" }).waitFor();
    await hit(find);
    await query.fill("repaired");
    assert.equal(await count.textContent(), "1 of 1 · B2");
    await marked.evaluate(cell => {
      getSelection().selectAllChildren(cell);
      delete window.copiedCell;
    });
    await page.getByRole("button", { name: "Copy preview link" }).hover();
    await page.mouse.down();
    text = `header${sep}repaired\r\nleft${sep}moved`;
    watch.peer.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId: watch.id } }));
    await marked.filter({ hasText: "moved" }).waitFor();
    await page.mouse.up();
    await panel.getByRole("alert").filter({ hasText: "Select the cell text again." }).waitFor();
    assert.equal(await page.evaluate(() => window.copiedCell), undefined);
    await page.evaluate(() => getSelection().removeAllRanges());
    assert.equal(await count.textContent(), "1 of 1 · B1");
    await expectLink("B1");

    text = [["ID", "pH", "C", "OK?"], ["1", "7.1", "18", "Y"]].map(row => row.join(sep)).join("\r\n");
    watch.peer.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId: watch.id } }));
    await marked.filter({ hasText: "7.1" }).waitFor();
    assert.equal(await count.textContent(), "No matches");
    await expectLink("B2");
    await query.press("Escape");
    if (await wrap.getAttribute("aria-pressed") !== "true") await hit(wrap);
    const scroller = pane.locator(".table-scroll");
    assert(await scroller.evaluate(el => el.firstElementChild.getBoundingClientRect().width < el.clientWidth &&
      el.scrollWidth === el.clientWidth));

    const note = `Start ${"Reading from the pier. ".repeat(8)}${"x".repeat(420)}\r\nEnd of reading.`;
    text = `station${sep}note${sep}unit\r\nW4${sep}"${note}"${sep}cm`;
    watch.peer.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId: watch.id } }));
    await marked.filter({ hasText: "End of reading." }).waitFor();
    assert.equal(await marked.textContent(), note);
    const wrappedWidth = await marked.evaluate(el => el.getBoundingClientRect().width);
    assert(await marked.evaluate(el => {
      const width = el.closest(".table-scroll").clientWidth;
      const rect = el.getBoundingClientRect(), lineHeight = parseFloat(getComputedStyle(el).lineHeight);
      const range = new Range();
      range.selectNodeContents(el);
      return rect.width <= width && rect.height > lineHeight * 3 &&
        el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1 &&
        range.getBoundingClientRect().bottom <= rect.bottom + 1;
    }));
    await hit(wrap);
    assert.equal(await wrap.getAttribute("aria-pressed"), "false");
    assert(await marked.evaluate((el, wrapped) => el.getBoundingClientRect().width > wrapped &&
      el.closest(".table-scroll").scrollWidth > el.closest(".table-scroll").clientWidth, wrappedWidth));
    await hit(wrap);
    assert.equal(await marked.evaluate(el => el.getBoundingClientRect().width), wrappedWidth);

    const record = Array(20).fill("0").join(sep) + "\r\n";
    const denseTable = record.repeat(499) + record.replace("0", "last visible") + "omitted reading";
    text = denseTable;
    url.searchParams.delete("cell");
    await page.goto(url.href);
    await notice.filter({ hasText: "500 records in Table view" }).waitFor();
    assert.equal(await pane.locator("tr").count(), 500);
    assert.equal(await pane.locator("td").count(), 10000);
    await hit(find);
    await query.fill("last visible");
    assert.equal(await count.textContent(), "1 of 1 in preview · A500");
    await expectDownload(record.replace("0", "last visible"), true);
    await expectLink("A500");
    await query.fill("omitted reading");
    assert.equal(await count.textContent(), "No matches in preview");
    await hit(panel.getByRole("button", { name: "Source", exact: true }));
    assert.equal(await count.textContent(), "1 of 1");
    await hit(panel.getByRole("button", { name: "Table", exact: true }));
    assert.equal(await count.textContent(), "No matches in preview");
    text = "sample\r\nomitted reading";
    watch.peer.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId: watch.id } }));
    await count.filter({ hasText: "1 of 1 · A2" }).waitFor();
    if (!touch) {
      await hit(panel.getByRole("button", { name: "Source", exact: true }));
      assert.equal(await count.textContent(), "1 of 1");
      await pane.focus();
      await pane.locator("pre code").evaluate(code => {
        getSelection().setBaseAndExtent(code.firstChild, 0, code.firstChild, "sample".length);
      });
      const stops = await tabTo(page.locator("#file-preview-copy-link"));
      assert(stops.includes("file-preview-query"));
      await page.evaluate(() => { delete window.copiedCell; });
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => window.copiedCell);
      const copied = new URL(await page.evaluate(() => window.copiedCell));
      assert.match(copied.searchParams.get("sourceLines"), /^1\./);
    }

    text = denseTable + "\r\n" + "x".repeat(initial);
    url.searchParams.set("cell", "A501");
    const beforeLimited = limits.length;
    await page.goto(url.href);
    await notice.filter({ hasText: "Cell A501 is beyond the records shown" }).waitFor();
    assert(await page.locator("#file-preview-more").isHidden());
    await openGoTo();
    await submit("A501");
    await error.filter({ hasText: "Cell A501 is beyond the records shown" }).waitFor();
    await submit("A500");
    await expectCell("A500", "last visible");
    for (let i = 0; i < 120; i++) await page.keyboard.down("ArrowUp");
    await page.keyboard.up("ArrowUp");
    await expectCell("A380", "0");
    const readsBeforeJump = limits.length;
    await page.keyboard.press("Control+Home");
    await expectCell("A1", "0");
    await page.keyboard.press("Meta+End");
    await expectCell("T500", "0");
    assert.equal(limits.length, readsBeforeJump);
    await hit(find);
    await query.fill("omitted reading");
    assert.equal(await count.textContent(), "No matches in preview");
    assert(await page.locator("#file-preview-find-more").isHidden());
    assert.equal(Math.max(...limits.slice(beforeLimited)), initial);
    await hit(panel.getByRole("button", { name: "Source", exact: true }));
    await pane.locator("pre.preview-source").waitFor();
    assert(await page.locator("#file-preview-more").isVisible());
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
