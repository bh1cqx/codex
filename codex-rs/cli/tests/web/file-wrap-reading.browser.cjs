const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const id = "00000000-0000-4000-8000-000000000184";
const text = Array.from({ length: 300 }, (_, i) =>
  i % 2 === 0
    ? `// ${i + 1} ${"Status changed while comparing the previous response with the current one. ".repeat(4)}`
    : `// short line ${i + 1} for the preview`,
).join("\n");
const term = "short line 120";
async function review(browser, mobile, detached, markdown) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1360, height: 760 },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: "reduce",
  });
  let peer,
    watch,
    reads = 0;
  const name = markdown ? "notes.md" : "driver.js",
    path = "/project/" + name;
  const otherBlock = text
    .replaceAll("short line", "old sample")
    .split("\n")
    .slice(0, 140)
    .join("\n");
  let doc = markdown
    ? `# Preview notes\n\n\`\`\`js\n${otherBlock}\n\`\`\`\n\nSecond example\n\n\`\`\`js\n${text}\n\`\`\`\n\nMore notes.`
    : text;
  const turn = {
    id: "turn",
    status: "completed",
    items: [
      {
        id: "entry",
        type: "agentMessage",
        phase: "final_answer",
        text: `Read [the source](${name}).`,
      },
    ],
  };
  try {
    await fixture([id], ({ method, id: rid, params, peer: socket }) => {
      let r;
      if (method === "initialize") r = { userAgent: "codex/0.174.0" };
      else if (method === "thread/resume" || method === "thread/read")
        r = {
          thread: {
            id,
            name: "Preview reader",
            cwd: "/project",
            status: { type: "idle" },
            canAcceptDirectInput: true,
          },
          initialTurnsPage: { data: [turn], nextCursor: null },
        };
      else if (method === "web/filePreview/watch") {
        peer = socket;
        watch = params.watchId;
        r = {};
      } else if (method === "web/preferences/get")
        r = {
          palette: "github",
          colorScheme: "light",
          mobileFontSizes: { other: 24 },
        };
      else return false;
      socket.send(JSON.stringify({ id: rid, result: r }));
      return true;
    })(ctx);
    await ctx.route("**/local-file/preview", (route) => {
      reads++;
      return route.fulfill({
        json: {
          name,
          path,
          kind: "text",
          text: doc,
          size: Buffer.byteLength(doc),
          truncated: false,
        },
      });
    });
    let p = await ctx.newPage();
    const hit = (loc) => (mobile ? loc.tap() : loc.click());
    await p.goto(origin + "/?thread=" + id + "#token=fixture");
    if (!detached && !markdown) {
      const composer = p.locator("#message");
      await composer.fill("Keep the original notes for this review.");
      const sampled = await composer.evaluate(async (field) => {
        const { caretAt } = await import("./file-preview.js");
        const rect = field.getBoundingClientRect();
        const style = getComputedStyle(field);
        const x = rect.left + parseFloat(style.paddingLeft) + 36;
        const y = rect.top + parseFloat(style.paddingTop) + parseFloat(style.fontSize) / 2;
        const point = document.caretPositionFromPoint?.(x, y);
        const nativeRange = document.caretRangeFromPoint?.(x, y);
        const range = caretAt(x, y);
        return {
          hitComposer: document.elementFromPoint(x, y) === field,
          valueOffset: point?.offsetNode === field && point.offset > field.childNodes.length,
          agreesWithNativeRange: range?.startContainer === nativeRange?.startContainer &&
            range?.startOffset === nativeRange?.startOffset,
        };
      });
      assert(sampled.hitComposer);
      if (sampled.valueOffset)
        assert(sampled.agreesWithNativeRange, "A text field value offset should use the native DOM range");
      assert.equal(await composer.inputValue(), "Keep the original notes for this review.");
    }
    await hit(p.getByRole("link", { name: "the source" }));
    if (detached) {
      const [pop] = await Promise.all([
        ctx.waitForEvent("page"),
        hit(p.getByRole("button", { name: "Pop out", exact: true })),
      ]);
      p = pop;
      await p.setViewportSize({ width: mobile ? 320 : 1360, height: 760 });
    }
    const pane = p.locator("#file-preview-content"),
      wrap = p.getByRole("button", { name: "Wrap lines" }),
      query = p.locator("#file-preview-query");
    await pane.locator("pre code").first().waitFor();
    p.setDefaultTimeout(6000);
    async function passage(action) {
      return pane.evaluate(
        (el, { term, action }) => {
          const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let n, index;
          while (walk.nextNode()) {
            n = walk.currentNode;
            index = n.data.indexOf(term);
            if (index >= 0) break;
          }
          if (index < 0) throw Error("Reading line missing");
          const range = new Range();
          range.setStart(n, index);
          range.setEnd(n, index + term.length);
          const inner = n.parentElement.closest(".rich pre") || el;
          const point = () => {
            const row = range.getBoundingClientRect(),
              box = inner.getBoundingClientRect(),
              outer = el.getBoundingClientRect(),
              x = Math.max(box.left + 2, Math.min(box.right - 3, row.left + 3)),
              y = row.top + row.height / 2;
            return {
              inPane: row.top - outer.top,
              inBlock: row.top - box.top,
              visible:
                y >= Math.max(outer.top, box.top) &&
                y <= Math.min(outer.bottom, box.bottom) &&
                inner.contains(document.elementFromPoint(x, y)),
              selection: getSelection().toString(),
              focus: document.activeElement.id,
              scroll: inner.scrollTop,
            };
          };
          if (action === "place") {
            if (inner !== el)
              el.scrollTop +=
                inner.getBoundingClientRect().top -
                el.getBoundingClientRect().top -
                Math.min(210, el.clientHeight * 0.32);
            inner.scrollTop += point().inBlock - 23;
          }
          if (action === "select")
            getSelection().setBaseAndExtent(n, index, n, index + term.length);
          return point();
        },
        { term, action },
      );
    }
    const settle = () =>
      p.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
    async function retained(before, selection = false) {
      await settle();
      const after = await passage();
      assert(
        after.visible,
        `Lost ${name} at ${before.inPane} -> ${after.inPane}`,
      );
      assert(
        Math.abs(after.inPane - before.inPane) <= 2,
        JSON.stringify({ before, after }),
      );
      assert(Math.abs(after.inBlock - before.inBlock) <= 2);
      if (selection) assert.equal(after.selection, term);
      return after;
    }
    const prefKey = (await p.evaluate(
      () => matchMedia("(max-width: 760px)").matches,
    )) ? "mobileViewerWrap" : "desktopViewerWrap";
    const setDefaultWrap = async () => {
      const initialWrap = await wrap.getAttribute("aria-pressed");
      peer.send(JSON.stringify({
        method: "web/preferences/changed",
        params: {
          palette: "github",
          colorScheme: "light",
          mobileFontSizes: { other: 24 },
          [prefKey]: initialWrap !== "true",
        },
      }));
      await p.waitForFunction(
        (v) => document.getElementById("file-preview-wrap").getAttribute("aria-pressed") !== v,
        initialWrap,
      );
    };
    await pane.focus();
    if (markdown) {
      await pane
        .locator("pre")
        .first()
        .evaluate((e) => (e.scrollTop = 1200));
      await settle();
    }
    await passage("place");
    await settle();
    const before = await passage();
    assert(before.visible);
    const firstReads = reads;
    if (markdown) {
      const rendered = p.locator("#file-preview-rendered"),
        raw = p.locator("#file-preview-source");
      await hit(rendered);
      await retained(before);
      await hit(raw);
      await pane.locator("pre.preview-source").waitFor();
      await setDefaultWrap();
      await settle();
      const sourceTop = await pane.evaluate((el) => {
        el.scrollTop = el.scrollHeight / 3;
        return el.scrollTop;
      });
      assert(sourceTop > 100);
      await hit(rendered);
      await retained(before);
      await hit(raw);
      await settle();
      assert(Math.abs(await pane.evaluate((el) => el.scrollTop) - sourceTop) <= 2);
      await hit(rendered);
      await retained(before);
      assert.equal(reads, firstReads);
    }
    await pane.focus();
    await setDefaultWrap();
    await retained(before);
    assert(await pane.evaluate((e) => document.activeElement === e));
    await hit(wrap);
    await retained(before);
    await wrap.focus();
    await p.keyboard.press("Enter");
    await retained(before);
    assert(await wrap.evaluate((e) => document.activeElement === e));
    await hit(p.getByRole("button", { name: "Find in file" }));
    await query.fill(term);
    await p.waitForFunction(
      () =>
        document.getElementById("file-preview-find-count").textContent ===
        "1 of 1",
    );
    const found = await passage();
    assert(found.visible);
    await hit(wrap);
    await retained(found);
    assert(
      (await p.evaluate(() =>
        [...CSS.highlights.get("file-preview-find")][0].toString(),
      )) === term,
    );
    await hit(p.getByRole("button", { name: "Close find" }));
    await passage("place");
    const picked = await passage("select");
    assert.equal(picked.selection, term);
    await hit(wrap);
    await retained(picked, true);
    assert.equal(reads, firstReads);
    await p.evaluate(() => getSelection().removeAllRanges());
    doc += "\n\nUpdated while open.";
    peer.send(
      JSON.stringify({
        method: "web/filePreview/changed",
        params: { watchId: watch },
      }),
    );
    await p.waitForFunction(() =>
      document
        .getElementById("file-preview-content")
        .textContent.includes("Updated while open."),
    );
    const updated = await passage();
    assert(updated.visible, JSON.stringify(updated));
    await hit(wrap);
    await retained(updated);
    const block = markdown ? pane.locator("pre").last() : pane;
    const scrollTop = await block.evaluate((el) => el.scrollTop);
    await block.evaluate((el) => el.scrollBy({ top: 95, behavior: "instant" }));
    await settle();
    assert((await block.evaluate((el) => el.scrollTop)) > scrollTop + 60);
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const mobile of [false, true])
      for (const markdown of [false, true])
        for (const detached of [false, true])
          await review(b, mobile, detached, markdown);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e.stack);
  process.exitCode = 1;
});
