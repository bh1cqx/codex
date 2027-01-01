// Hold history responses until a selected patch is visible, then prepend real file-change items.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium, webkit } = require("playwright");
const assets = path.resolve(__dirname, "../../src/agents_web"),
  origin = "http://127.0.0.1:3492";
async function verify(browser, selectedFile, pickLine = true) {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 780 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const page = await ctx.newPage();
    await page.route(origin + "/**", async (req) => {
      let name = new URL(req.request().url()).pathname.slice(1) || "index.html";
      let text = await fs.readFile(path.join(assets, name), "utf8");
      if (name === "index.html")
        text = text.replace(
          '<script id="browser-app" type="module" src="/app.js"></script>',
          '<link rel="stylesheet" href="/diff-panel.css"><link rel="stylesheet" href="/file-preview.css">',
        );
      await req.fulfill({
        body: text,
        contentType: name.endsWith(".js")
          ? "text/javascript"
          : name.endsWith(".css")
            ? "text/css"
            : "text/html",
      });
    });
    await page.goto(origin);
    const original = await page.evaluate(
      async ({ selectedFile, pickLine }) => {
        const { sessionDiff, resolveDiffFile } = await import("/diff.js"),
          { installDiffPanel } = await import("/diff-panel.js");
        const turn = (n) => ({
          id: `turn-${n}`,
          items: [
            {
              type: "fileChange",
              id: `c${n}`,
              status: "completed",
              changes: Array.from({ length: 9 }, (_, file) => ({
                path: `src/file-${file}.js`,
                kind: { type: "update" },
                diff:
                  `@@ -1,120 +1,120 @@\n` +
                  Array.from(
                    { length: 120 },
                    (_, line) =>
                      `-old ${n}/${file}/${line}\n+new ${n}/${file}/${line}\n`,
                  ).join(""),
              })),
            },
          ],
        });
        const state = {
          selectedId: "main",
          connection: "connected",
          thread: { cwd: "/fixture" },
          preferences: { diffLayout: "unified" },
          turns: [turn(9)],
          hasOlderTurns: true,
        };
        window.advance = null;
        let newest = 9;
        document.getElementById("workspace").hidden = true;
        const panel = installDiffPanel({
          getState: () => state,
          getDiff: () => sessionDiff(state.turns),
          resolveDiffFile,
          loadOlder: () =>
            new Promise(
              (resolve) =>
                (window.advance = () => {
                  window.advance = null;
                  const earlier = turn(--newest);
                  // The new file sorts before the one on screen; the same page also prepends to its existing edits.
                  earlier.items[0].changes.unshift({
                    ...earlier.items[0].changes[0],
                    path: `src/aaa-earlier-${newest}.js`,
                  });
                  state.turns = [earlier, ...state.turns];
                  state.hasOlderTurns = newest > 6;
                  resolve();
                }),
            ),
          onAsk: (q) => (window.quotation = q),
        });
        const pane = document.querySelector("#diff-details");
        pane.style.overflowAnchor = "none";
        panel.show(selectedFile ? "src/file-4.js" : null);
        window.frame = () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
        window.anchor = [...pane.querySelectorAll(".diff-code")].find(
          (n) => n.textContent === "-old 9/4/88\n",
        );
        pane.scrollTop +=
          anchor.getBoundingClientRect().top -
          pane.getBoundingClientRect().top -
          116;
        if (pickLine) anchor.click();
        window.reading = () => {
          const b = pane.getBoundingClientRect();
          return {
            visible: document
              .elementFromPoint(b.x + 100, b.y + 122)
              ?.closest(".diff-code")?.textContent,
            offset: anchor.getBoundingClientRect().top - b.y,
            connected: anchor.isConnected,
            selected:
              Boolean(pane.querySelector("[data-line-selected]")) ||
              !getSelection().isCollapsed,
            focused: pane.contains(document.activeElement),
            at: anchor.getBoundingClientRect().top,
            rows: pane.querySelectorAll(".diff-code").length,
          };
        };
        await frame();
        return reading();
      },
      { selectedFile, pickLine },
    );
    assert.equal(original.visible, "-old 9/4/88\n");
    if (!pickLine) {
      assert.equal(original.selected, false);
      assert.equal(original.focused, false);
    }
    for (let i = 0; i < 3; i++) {
      const current = await page.evaluate(async () => {
        advance();
        await frame();
        return reading();
      });
      assert.equal(current.connected, true);
      assert.equal(current.visible, original.visible);
      assert(Math.abs(current.offset - original.offset) < 1);
      assert(current.rows < 4500);
      if (!pickLine) {
        assert.equal(current.selected, false);
        assert.equal(current.focused, false);
        assert(Math.abs(current.at - original.at) < 1);
      }
    }
    if (!pickLine) return;
    await page.locator("#diff-ask").tap();
    assert.equal(await page.evaluate(() => quotation.excerpt), "-old 9/4/88\n");
    if (!selectedFile) {
      const copies = page.locator(".diff-deferred");
      assert(
        (await copies.count()) > 0,
        "large offscreen edits use plain source while not decorated",
      );
      assert.match(await copies.first().textContent(), /old [6-9]\/\d\/0/);
      const seen = [];
      for (let i = 0; i < 7; i++) {
        await page.locator("#diff-next-hunk").focus();
        await page.keyboard.press("Enter");
        const marker = await page.evaluate(() => {
          const n = document.activeElement;
          return (
            n?.classList.contains("diff-hunk-start") &&
            [
              n.closest(".diff-file").querySelector(".diff-file-toggle")
                .textContent,
              n.closest(".diff-edit").dataset.turnId,
            ].join("/")
          );
        });
        assert(marker);
        seen.push(marker);
      }
      assert.equal(new Set(seen).size, 7);
    }
  } finally {
    await ctx.close();
  }
}
if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const browser = await engine.launch(
      engine === chromium
        ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
        : {},
    );
    try {
      await verify(browser, false, false);
      await verify(browser, false);
      await verify(browser, true);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
