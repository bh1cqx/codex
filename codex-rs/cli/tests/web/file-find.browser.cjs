const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000076";
const cwd = "/project";
const row = {
  id,
  cwd,
  name: "Field notes",
  source: "cli",
  historyMode: "paginated",
  canAcceptDirectInput: true,
  status: { type: "idle" },
};
const turn = {
  id: "review",
  status: "completed",
  items: [
    {
      id: "links",
      type: "agentMessage",
      phase: "final_answer",
      text: "Look for cobalt-marker and conversation-only. Read [Guide](guide.md), [code](src.js:2), [JSON](labels.json), [table](labels.csv), or the [folder](notes/).",
    },
  ],
};
const phrase = "Cobalt-marker";
const prose = "Review the markings in this section. ".repeat(50);
const files = {
  "src.js": [
    "function main() {",
    '  let source_cobalt = "Cobalt COBALT";',
    `// ${"x".repeat(400)} end_marker CoBaLt`,
    `${" ".repeat(200)}const invoiceDepartment = 418;`,
    '  let coBalt = "COBALT";',
    "}",
    "",
  ].join("\n"),
  "labels.json": '{"label":"amber amber"}',
  "labels.csv": "amber amber,sample\n",
};
const initial = [
  "# Map",
  "",
  `First ${phrase}.`,
  "",
  "Copper **interval** and a [connection](https://example.org/private-destination).",
  "![A graph](graph.png)",
  "[Source file](src.js)",
  "",
  "Labels: vein, sample_vein, 石vein, vein\u0301, VEIN, and vein.",
  "",
  prose,
  "",
  `Second ${phrase.toUpperCase()}.`,
  "",
  prose,
  "",
  `Third ${phrase}: literal [Q+].`,
  "",
  "```js",
  "let example = 42;",
  ...Array(65).fill("// Some context"),
  `// ${"x".repeat(400)} nested-fence-target`,
  "```",
  "",
  "| Label | Value |",
  "| --- | --- |",
  `| Row | ${"x".repeat(400)} nested-table-target |`,
].join("\n");

async function checkTouchTargets(form) {
  const controls = await form.locator(":is(label, button):not([hidden])")
    .evaluateAll(elements => elements.map(el => {
      const r = el.getBoundingClientRect();
      return {
        target: el.getAttribute("aria-label") || el.textContent.trim(),
        tappable: r.left >= 0 && r.right <= innerWidth && r.width >= 44 && r.height >= 44 &&
          document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest("label, button") === el,
      };
    }));
  for (const { target, tappable } of controls) assert(tappable, target);
}

async function verify(browser, mobile, detached) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1100, height: 800 },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: "reduce",
  });
  let entries = [
      { name: "monthly-Q+決算.md", kind: "file" },
      { name: "monthly-Q+決算額.md", kind: "file" },
      { name: "summary", kind: "directory" },
      { name: "weekly-Q+決算.md", kind: "file" },
    ],
    doc = initial,
    readCount = 0,
    peer,
    watchId;
  try {
    await fixture([id], ({ peer: socket, id: rpc, method, params }) => {
      let result;
      if (method === "initialize") result = { userAgent: "codex/0.174.0" };
      else if (method === "thread/resume" || method === "thread/read")
        result = {
          thread: row,
          initialTurnsPage: { data: [turn], nextCursor: null },
        };
      else if (method === "web/filePreview/watch") {
        peer = socket;
        watchId = params.watchId;
        result = {};
      } else if (method === "web/preferences/get")
        result = {
          palette: "github",
          colorScheme: "light",
          mobileFontSizes: { other: 24 },
          desktopFontSizes: { other: 14 },
        };
      else return false;
      socket.send(JSON.stringify({ id: rpc, result }));
      return true;
    })(ctx);
    await ctx.route("**/local-file/preview", async (route) => {
      readCount++;
      const path = route.request().postDataJSON().path,
        name = path.split("/").filter(Boolean).at(-1);
      if (name === "notes")
        return route.fulfill({
          json: {
            name,
            path,
            kind: "directory",
            entries,
            size: null,
            truncated: entries.length > 0,
          },
        });
      if (name === "guide.md" && doc === null)
        return route.fulfill({
          status: 404,
          json: { error: "Missing test file." },
        });
      const guide = name === "guide.md", text = guide ? doc : files[name];
      return route.fulfill({
        json: {
          name,
          path,
          kind: "text",
          text,
          size: guide ? 160000 : text.length,
          truncated: guide,
        },
      });
    });
    let page = await ctx.newPage();
    await page.goto(`${origin}/?thread=${id}#token=fixture`);
    const hit = (loc) => (mobile ? loc.tap() : loc.click());
    await hit(
      page
        .locator('[data-item-id="links"]')
        .getByRole("link", { name: "Guide", exact: true }),
    );
    if (detached) {
      const [popup] = await Promise.all([
        ctx.waitForEvent("page"),
        hit(page.getByRole("button", { name: "Pop out", exact: true })),
      ]);
      if (mobile) await popup.setViewportSize(page.viewportSize());
      page = popup;
      // Connecting the popup can replace its initial preview and clear the selection.
      await page.locator('#connection[data-state="connected"]').waitFor({ state: "attached" });
    }
    const panel = page.locator("#file-preview"),
      pane = page.locator("#file-preview-content");
    const find = panel.getByRole("button", {
        name: "Find in file",
        exact: true,
      }),
      query = panel.getByRole("textbox", { name: "Find in file", exact: true });
    const matchCase = panel.getByRole("checkbox", { name: "Match case", exact: true });
    const wholeWords = panel.getByRole("checkbox", { name: "Whole words", exact: true });
    const onePerLine = panel.getByRole("checkbox", { name: "One match per line", exact: true });
    const previous = panel.getByRole("button", { name: "Previous match" }),
      next = panel.getByRole("button", { name: "Next match" }),
      close = panel.getByRole("button", { name: "Close find" });
    const count = (val) =>
      page.waitForFunction(
        (expected) =>
          document.getElementById("file-preview-find-count").textContent ===
          expected,
        val,
      );
    await find.waitFor();
    const selectedTerm = await pane.locator("p").filter({ hasText: "Second COBALT-MARKER." }).evaluate((paragraph) => {
      const text = paragraph.firstChild;
      const word = "COBALT-MARKER", start = text.data.indexOf(word);
      getSelection().setBaseAndExtent(text, start, text, start + word.length);
      return word;
    });
    if (mobile) await hit(find);
    else {
      await panel.getByRole("button", { name: "Close", exact: true }).focus();
      await page.keyboard.press("Control+f");
    }
    assert(await query.evaluate((e) => e === document.activeElement));
    assert.equal(await query.getAttribute("autocapitalize"), "none");
    assert.equal(await query.inputValue(), selectedTerm);
    await count("2 of 3 in preview");
    assert.equal(await matchCase.isChecked(), false);
    assert.equal(await wholeWords.isChecked(), false);
    assert(await onePerLine.isHidden());
    await hit(matchCase);
    await count("1 of 1 in preview");
    const highlighted = () => page.evaluate(() => {
      const [range] = CSS.highlights.get("file-preview-find");
      return range.toString();
    });
    assert.equal(await highlighted(), selectedTerm);
    await hit(matchCase);
    await count("2 of 3 in preview");
    const counter = await panel
      .locator("#file-preview-find-count")
      .evaluateHandle((status) => status.firstChild);
    await query.press("Enter");
    await count("3 of 3 in preview");
    assert(await counter.evaluate((text) => text.isConnected), "Match navigation replaced the count text");
    await counter.dispose();
    await query.fill("marker");
    assert.equal(await panel.locator("#file-preview-find-count").textContent(), "3 of 3 in preview");
    assert.equal(await highlighted(), "marker");
    await query.fill("COBALT-MARKER");
    await count("3 of 3 in preview");
    assert.equal(await highlighted(), phrase);
    await query.fill("COBALT-MARKERS");
    await count("No matches in preview");
    await query.press("Backspace");
    await count("3 of 3 in preview");
    await query.fill("");
    assert(await next.isDisabled());
    const before = readCount;
    for (const [q, expected] of [
      ["conversation-only", "No matches"],
      ["Download file", "No matches"],
      ["Copy", "No matches"],
      ["Preview image", "No matches"],
      ["private-destination", "No matches"],
      ["copper interval", "1 of 1"],
      ["[Q+]", "1 of 1"],
      ["cobalt-marker", "1 of 3"],
    ]) {
      await query.fill(q);
      await count(expected + " in preview");
    }
    const wrapButton = panel.getByRole("button", { name: "Wrap lines" });
    if ((await wrapButton.getAttribute("aria-pressed")) === "true")
      await hit(wrapButton);
    for (const word of ["nested-fence-target", "nested-table-target"]) {
      await query.fill(word);
      await count("1 of 1 in preview");
      assert(
        await pane.evaluate((root) => {
          const [range] = CSS.highlights.get("file-preview-find");
          const r = range.getBoundingClientRect();
          for (
            let e = range.startContainer.parentElement;
            e && e !== root.parentElement;
            e = e.parentElement
          ) {
            if (e.clientWidth > 0 && e.scrollWidth > e.clientWidth) {
              const box = e.getBoundingClientRect();
              if (r.left < box.left - 1 || r.right > box.right + 1)
                return false;
            }
            if (e.clientHeight > 0 && e.scrollHeight > e.clientHeight) {
              const box = e.getBoundingClientRect();
              if (r.top < box.top - 1 || r.bottom > box.bottom + 1)
                return false;
            }
          }
          return true;
        }),
      );
    }
    await query.fill("copper interval");
    await count("1 of 1 in preview");
    assert(
      await page.evaluate(() => {
        const [range] = CSS.highlights.get("file-preview-find");
        return (
          range.toString() === "Copper interval" &&
          range.startContainer !== range.endContainer &&
          range.startOffset === 0 &&
          range.endContainer.textContent === "interval" &&
          range.endOffset === range.endContainer.length
        );
      }),
    );
    await query.fill("cobalt-marker");
    await count("1 of 3 in preview");
    if (mobile) await hit(next);
    else await query.press("Enter");
    await count("2 of 3 in preview");
    await query.press("Shift+Enter");
    await count("1 of 3 in preview");
    await hit(previous);
    await count("3 of 3 in preview");
    const matchVisible = () => pane.evaluate((root) => {
      const [range] = CSS.highlights.get("file-preview-find"),
        r = range.getClientRects()[0],
        p = root.getBoundingClientRect();
      return (
        r.top >= p.top - 1 &&
        r.bottom <= p.bottom + 1 &&
        r.left >= p.left - 1 &&
        r.left <= p.right
      );
    });
    assert(await matchVisible());
    assert.equal(readCount, before);
    await hit(panel.getByRole("button", { name: "Source", exact: true }));
    await count("3 of 3 in preview");
    assert.equal(await onePerLine.isChecked(), false);
    await hit(wrapButton);
    await query.fill("Review");
    await query.press("Shift+Enter");
    await count("100 of 100 in preview");
    await hit(onePerLine);
    await count("2 of 2 lines in preview");
    const sourceOffset = () => pane.evaluate((root) => {
      const [match] = CSS.highlights.get("file-preview-find");
      const prefix = new Range();
      prefix.selectNodeContents(root.querySelector("code"));
      prefix.setEnd(match.startContainer, match.startOffset);
      return prefix.toString().length;
    });
    assert.equal(await sourceOffset(), doc.lastIndexOf(prose));
    await hit(next);
    await count("1 of 2 lines in preview");
    assert.equal(await sourceOffset(), doc.indexOf(prose));
    await hit(wrapButton);
    await query.fill("PRIVATE-DESTINATION");
    await count("1 of 1 line in preview");
    await hit(matchCase);
    await count("No matching lines in preview");
    assert(await next.isDisabled());
    await query.fill("private-destination");
    await count("1 of 1 line in preview");
    await hit(panel.getByRole("button", { name: "Preview", exact: true }));
    await count("No matches in preview");
    assert(await onePerLine.isHidden());
    assert(await matchCase.isChecked());
    await hit(matchCase);
    await hit(close);
    await hit(find);
    await query.fill("cobalt-marker");
    await count("1 of 3 in preview");
    await query.press("Enter");
    await count("2 of 3 in preview");
    await hit(panel.getByRole("button", { name: "Source", exact: true }));
    await count("2 of 3 in preview");
    assert(await matchVisible(), "The active find result takes priority over the saved Source position");
    await hit(panel.getByRole("button", { name: "Preview", exact: true }));
    await count("2 of 3 in preview");
    assert(await matchVisible());
    const selection = await pane.evaluate((root) => {
      const node = root.querySelector("strong").firstChild;
      getSelection().setBaseAndExtent(node, 0, node, node.length);
      return getSelection().toString();
    });
    assert.equal(selection, "interval");
    doc = initial + "\n\nAnother cobalt-marker.";
    peer.send(
      JSON.stringify({
        method: "web/filePreview/changed",
        params: { watchId },
      }),
    );
    await count("2 of 4 in preview");
    assert.equal(
      await page.evaluate(() => getSelection().toString()),
      selection,
    );
    doc = doc.replace("Review the markings", "A new cobalt-marker.\n\nReview the markings");
    peer.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId } }));
    await count("3 of 5 in preview");
    const passage = () => pane.evaluate(() => {
      const [range] = CSS.highlights.get("file-preview-find");
      return range.startContainer.parentElement.closest("p")?.textContent;
    });
    assert.match(await passage(), /^Second /);
    assert.equal(await page.evaluate(() => getSelection().toString()), selection);
    await hit(next);
    assert.match(await passage(), /^Third /);
    await hit(previous);
    doc = doc.replace("A new cobalt-marker.\n\nReview the markings", "Review the markings");
    peer.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId } }));
    await count("2 of 4 in preview");
    assert.match(await passage(), /^Second /);
    await query.fill("vein");
    await query.press("Shift+Enter");
    await count("6 of 6 in preview");
    await query.fill("vein,");
    await count("1 of 4 in preview");
    await query.fill("vein");
    await query.press("Enter");
    await count("2 of 6 in preview");
    await hit(wholeWords);
    await count("2 of 3 in preview");
    assert.equal(await highlighted(), "VEIN");
    await hit(wholeWords);
    await count("5 of 6 in preview");
    await hit(wholeWords);
    await count("2 of 3 in preview");
    assert.equal(await highlighted(), "VEIN");
    await wholeWords.press("Shift+Enter");
    await count("1 of 3 in preview");
    await query.fill("cobalt-marker");
    await query.press("Enter");
    await count("2 of 4 in preview");
    await hit(matchCase);
    await count("1 of 1 in preview");
    assert.match(await passage(), /^Another /);
    if (mobile) {
      await checkTouchTargets(panel.locator("#file-preview-find-form"));
    }
    await query.focus();
    await page.keyboard.press("Escape");
    await query.waitFor({ state: "hidden" });
    assert(await find.evaluate((e) => e === document.activeElement));
    assert(await panel.isVisible());
    assert(
      !(await page.evaluate(() => CSS.highlights.has("file-preview-find"))),
    );
    await hit(find);
    assert.equal(await matchCase.isChecked(), false);
    assert.equal(await wholeWords.isChecked(), false);
    await query.fill("cobalt-marker");
    await count("1 of 4 in preview");
    await hit(close);
    assert(await find.evaluate((e) => e === document.activeElement));
    await hit(pane.getByRole("link", { name: "Source file", exact: true }));
    await pane.locator("pre.preview-source").waitFor();
    await page.keyboard.press("Control+f");
    await query.waitFor();
    await pane.evaluate(box => {
      const next = TreeWalker.prototype.nextNode;
      window.sourceVisits = [];
      TreeWalker.prototype.nextNode = function () {
        const node = next.call(this);
        if (node && box.contains(this.root)) window.sourceVisits.push(node);
        return node;
      };
      window.restoreWalker = () => { TreeWalker.prototype.nextNode = next; };
    });
    await query.fill("missing source phrase");
    await count("No matches");
    assert.equal(await page.evaluate(() => window.sourceVisits.length), 0);
    await query.fill("function main");
    await count("1 of 1");
    assert.equal(await highlighted(), "function main");
    assert(await page.evaluate(() => {
      window.restoreWalker();
      return !window.sourceVisits.some(node => node.textContent.includes("source_cobalt"));
    }));
    await query.fill("source_cobalt");
    await count("1 of 1");
    await hit(wholeWords);
    await query.fill("cobalt");
    await query.press("Enter");
    await count("2 of 5");
    assert.equal(await highlighted(), "COBALT");
    await hit(onePerLine);
    await count("1 of 3 lines");
    assert.equal(await highlighted(), "Cobalt");
    await onePerLine.press("Shift+Enter");
    await count("3 of 3 lines");
    assert.equal(await highlighted(), "coBalt");
    await hit(previous);
    await count("2 of 3 lines");
    assert.equal(await highlighted(), "CoBaLt");
    await hit(matchCase);
    await count("No matching lines");
    await hit(close);
    await hit(find);
    assert.equal(await onePerLine.isChecked(), false);
    await query.fill("cobalt");
    await count("1 of 6");
    await hit(close);
    await pane.locator("code .tool-token-string").last().evaluate(span => {
      const text = span.firstChild;
      const term = "COBALT";
      const start = text.data.indexOf(term);
      getSelection().setBaseAndExtent(text, start, text, start + term.length);
    });
    await hit(find);
    assert.equal(await query.inputValue(), "COBALT");
    await count("6 of 6");
    await page.goBack();
    await pane
      .getByRole("link", { name: "Source file", exact: true })
      .waitFor();
    await page.keyboard.press("Control+f");
    await query.waitFor();
    assert.equal(await query.inputValue(), "");
    await page.keyboard.press("Escape");
    const changed = () =>
      peer.send(
        JSON.stringify({
          method: "web/filePreview/changed",
          params: { watchId },
        }),
      );
    for (const changedDoc of ["", null]) {
      await hit(find);
      await query.fill("map");
      await count("1 of 1 in preview");
      doc = changedDoc;
      changed();
      await find.waitFor({ state: "hidden" });
      await query.waitFor({ state: "hidden" });
      assert(await pane.evaluate((e) => e === document.activeElement));
      doc = initial;
      changed();
      await find.waitFor();
      await page.keyboard.press("Control+f");
      await query.waitFor();
      assert(await query.evaluate((e) => e === document.activeElement));
      assert.equal(await query.inputValue(), "");
      await page.keyboard.press("Escape");
    }
    if (!detached) {
      await hit(find);
      await query.fill("map");
      await count("1 of 1 in preview");
      const longQuery = "AbCdEf".repeat(6400);
      const lowercase = longQuery.toLowerCase();
      doc = `First ${longQuery}.\n\nSecond ${lowercase}.`;
      changed();
      await count("No matches in preview");
      await hit(matchCase);
      await query.fill(longQuery);
      await count("1 of 1 in preview");
      assert.equal(await highlighted(), longQuery);
      await hit(matchCase);
      await count("1 of 2 in preview");
      assert.equal(await highlighted(), longQuery);
      await query.press("Enter");
      await count("2 of 2 in preview");
      assert.equal(await highlighted(), lowercase);
      await page.goBack();
      await panel.waitFor({ state: "hidden" });
      await hit(
        page
          .locator('[data-item-id="links"]')
          .getByRole("link", { name: "code", exact: true }),
      );
      await pane.locator(".preview-line-target").waitFor();
      await hit(find);
      assert.equal(await query.inputValue(), "");
      await query.fill("let source_cobalt");
      await count("1 of 1");
      assert.equal(
        await pane
          .locator(".preview-line-target")
          .getAttribute("data-line-target"),
        "2",
      );
      assert(
        (await pane.locator("code").textContent()).includes(
          "let source_cobalt",
        ),
      );
      const wrap = panel.getByRole("button", { name: "Wrap lines" });
      if ((await wrap.getAttribute("aria-pressed")) === "true") await hit(wrap);
      await query.fill("end_marker");
      await count("1 of 1");
      assert(
        await pane.evaluate((e) => {
          const [range] = CSS.highlights.get("file-preview-find");
          const hit = range.getBoundingClientRect(),
            box = e.getBoundingClientRect();
          return (
            e.scrollLeft > 0 && hit.left >= box.left && hit.right <= box.right
          );
        }),
      );
      const statement = "const invoiceDepartment = 418";
      await query.fill(statement);
      await count("1 of 1");
      const clipped = await pane.evaluate((box) => {
        const [range] = CSS.highlights.get("file-preview-find");
        const first = range.getClientRects()[0];
        const left = box.getBoundingClientRect().left + box.clientLeft;
        box.scrollLeft += first.right - left - box.clientWidth + 10;
        const right = range.getBoundingClientRect().right;
        return (
          range.getClientRects().length > 1 && right > left + box.clientWidth
        );
      });
      assert(
        clipped,
        "The end of the syntax-colored match should start outside the pane",
      );
      await query.press("Enter");
      const visible = await pane.evaluate((box) => {
        const [range] = CSS.highlights.get("file-preview-find");
        const hit = range.getBoundingClientRect();
        const left = box.getBoundingClientRect().left + box.clientLeft;
        return hit.left >= left - 1 && hit.right <= left + box.clientWidth + 1;
      });
      assert(
        visible,
        "Find clipped the end of a matching JavaScript statement",
      );
      await hit(panel.getByRole("button", { name: "Go to line", exact: true }));
      await query.waitFor({ state: "hidden" });
      await panel.getByRole("textbox", { name: "Line or range" }).waitFor();
      await page.keyboard.press("Escape");
      await hit(panel.getByRole("button", { name: "Close", exact: true }));
      for (const [link, mode, address] of [["JSON", "Formatted", ""], ["table", "Table", " · A1"]]) {
        await hit(page.locator('[data-item-id="links"]').getByRole("link", { name: link, exact: true }));
        await hit(find);
        await hit(panel.getByRole("button", { name: "Source", exact: true }));
        await query.fill("amber");
        await hit(onePerLine);
        await count("1 of 1 line");
        await hit(panel.getByRole("button", { name: mode, exact: true }));
        assert(await onePerLine.isHidden());
        if (mode === "Table") {
          const perRow = panel.getByRole("checkbox", { name: "One match per row" });
          assert(await perRow.isChecked());
          await count("1 of 1 row" + address);
          await hit(perRow);
        }
        await count("1 of 2" + address);
        await query.press("Enter");
        await count("2 of 2" + address);
        await hit(panel.getByRole("button", { name: "Close", exact: true }));
      }
      await hit(
        page
          .locator('[data-item-id="links"]')
          .getByRole("link", { name: "folder", exact: true }),
      );
      const folderFind = panel.getByRole("button", { name: "Find in folder", exact: true });
      await folderFind.waitFor({ timeout: 3500 });
      await hit(folderFind);
      assert(await onePerLine.isHidden());
      const filenames = panel.getByRole("textbox", { name: "Find in folder", exact: true });
      const initialReads = readCount;
      await filenames.fill("q+決算");
      await count("1 of 3 in preview");
      await hit(wholeWords);
      await count("1 of 2 in preview");
      await hit(matchCase);
      await count("No matches in preview");
      await filenames.fill("Q+決算");
      await count("1 of 2 in preview");
      await filenames.press("Enter");
      await panel.getByText("2 of 2 in preview", { exact: true }).waitFor();
      const matchedName = () => pane.evaluate(() =>
        [...CSS.highlights.get("file-preview-find")][0].startContainer.parentElement.closest("li").textContent,
      );
      assert((await matchedName()).includes("weekly-Q+決算.md"));
      assert.equal(readCount, initialReads);
      entries.unshift(
        { name: "april-q+決算.md", kind: "file" },
        { name: "daily-Q+決算.md", kind: "file" },
      );
      peer.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId } }));
      await panel.getByText("3 of 3 in preview", { exact: true }).waitFor();
      assert((await matchedName()).includes("weekly-Q+決算.md"));
      await matchCase.press("Shift+Enter");
      await count("2 of 3 in preview");
      assert((await matchedName()).includes("monthly-Q+決算.md"));
      await matchCase.press("Enter");
      await count("3 of 3 in preview");
      entries = entries.filter((e) => !e.name.startsWith("weekly"));
      peer.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId } }));
      await panel.getByText("2 of 2 in preview", { exact: true }).waitFor();
      assert((await matchedName()).includes("monthly-Q+決算.md"));
      await filenames.fill("Folder");
      await panel.getByText("No matches in preview", { exact: true }).waitFor();
      assert.equal(readCount, initialReads + 2);
      entries = [];
      peer.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId } }));
      await pane.getByText("This folder is empty.").waitFor();
      assert(await folderFind.isHidden() && await filenames.isHidden());
    }
  } finally {
    await ctx.close();
  }
}
if (require.main === module) (async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const mobile of [false, true])
      for (const detached of [false, true])
        await verify(browser, mobile, detached);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
module.exports = { checkTouchTargets };
