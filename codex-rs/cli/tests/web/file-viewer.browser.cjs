const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function inspect(browser, width) {
  const ctx = await browser.newContext({
    viewport: { width, height: 760 },
    isMobile: width < 600,
    hasTouch: width < 600,
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    const app = await fs.readFile(
      path.join(__dirname, "../../src/agents_web/index.html"),
      "utf8",
    );
    const modal = app.match(
      /<dialog\b[^>]*\bid="file-preview"[\s\S]*?<\/dialog>/,
    )[0];
    const symbols = app.match(/<svg class="symbols"[\s\S]*?<\/svg>/)[0];
    const menu = app.match(
      /<div\b[^>]*\bid="file-preview-menu"[\s\S]*?<\/div>/,
    )[0];
    await fixture([])(page);
    await page.route(origin + "/viewer", (r) =>
      r.fulfill({
        contentType: "text/html",
        body: `<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/style.css?panel=viewer">${symbols}<button id="opener">Open</button>${modal}${menu}`,
      }),
    );
    await page.goto(origin + "/viewer");
    await page.evaluate(async () => {
      const { installFilePreview } = await import("/file-preview.js");
      const folder = "/sample",
        md = folder + "/notes.md",
        code = folder + "/main.rs",
        binary = folder + "/empty.bin";
      const entries = [
        { name: "notes.md", kind: "file" },
        { name: "main.rs", kind: "file" },
        { name: "empty.bin", kind: "file" },
        { name: "linked", kind: "symlink" },
        { name: "ports", kind: "other" },
      ];
      window.paths = { folder, md, code, binary };
      window.downloads = [];
      window.jumps = [];
      window.reads = [];
      window.pops = [];
      window.program =
        'pub fn show() {\r\n    let x = "<a>";\r\n    // tail\r\n}';
      window.article = "# Sample\n\n<script>literal</script>\n";
      window.unbroken = "\t    P" + "review".repeat(90) + "\r\n";
      window.displayPrefs = null;
      let retry = false;
      const text = (path, txt) => ({
        path,
        name: path.split("/").at(-1),
        kind: "text",
        size: txt.length,
        truncated: false,
        text: txt,
      });
      window.preview = installFilePreview({
        getPreferences: () => window.displayPrefs,
        async read(target, { signal }) {
          const path = target.path;
          window.reads.push(path);
          if (path === folder || path === "~/sample")
            return {
              path: folder,
              name: "sample",
              kind: "directory",
              size: null,
              truncated: true,
              entries,
            };
          if (path === md || path === "~/sample/notes.md")
            return text(md, window.article);
          if (path === code) return text(path, window.program);
          if (path === "/long.ts") return text(path, window.unbroken);
          if (path === "/sample/capture.png" || path === "/sample/drawing.svg")
            return {
              path,
              name: path.split("/").at(-1),
              kind: "image",
              truncated: false,
              size: 68,
              dataUrl: path.endsWith(".png")
                ? "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X8ZkAAAAASUVORK5CYII="
                : "data:image/svg+xml;base64,PHN2Zy8+",
            };
          if (path === binary)
            return {
              path,
              name: "empty.bin",
              kind: "binary",
              size: 1200,
              truncated: false,
            };
          if (path === "/slow")
            return new Promise((resolve) => {
              window.finishSlow = () => resolve(text(path, "obsolete"));
              window.lastSignal = signal;
            });
          if (path === "/retry" && !retry) {
            retry = true;
            throw Error("Unavailable for this test");
          }
          return text(path, "Recovered");
        },
        download: (target) => window.downloads.push(target.path),
        hrefFor: (target) => `/?file=${encodeURIComponent(target.path)}`,
        navigate(target) {
          window.jumps.push(target.path);
          void window.preview.show(target);
        },
        onClose: () => window.preview.close(),
        onPopOut: (target) => window.pops.push(target.path),
        renderMarkdown(value, target) {
          window.markdownPath = target.path;
          const body = document.createElement("div"),
            h = document.createElement("h3"),
            p = document.createElement("p");
          h.textContent = "Sample";
          p.textContent = value;
          const fenced = document.createElement("pre");
          const code = document.createElement("code");
          code.textContent = window.unbroken;
          fenced.append(code);
          const table = document.createElement("table");
          table.insertRow().insertCell().textContent = window.unbroken.trim();
          body.append(h, p, h.cloneNode(true), fenced, table);
          body.className = "rich";
          return body;
        },
      });
      document.addEventListener("contextmenu", (e) => {
        const a = e.target.closest("[data-local-path]");
        if (a) window.preview.openMenu(e, { path: a.dataset.localPath }, a);
      });
      document.getElementById("opener").onclick = () =>
        window.preview.show({ path: folder });
    });
    const view = page.locator("#file-preview");
    const lineLabel = view.locator(".preview-line-label");
    const content = page.locator("#file-preview-content");
    await page.locator("#opener").click();
    const md = view.getByRole("link", { name: /notes\.md/ });
    await md.waitFor();
    const goTo = view.getByRole("button", { name: "Go to line", exact: true });
    assert(!(await goTo.isVisible()));
    await view.getByRole("button", { name: "Download folder" }).click();
    assert.deepEqual(await page.evaluate(() => window.downloads), ["/sample"]);
    const modalBox = await view.boundingBox();
    assert(modalBox.width === width && modalBox.height === 760);
    assert(!(await view.getByRole("link", { name: /ports/ }).count()));
    assert(
      await view.getByText("Showing 5 entries.", { exact: false }).isVisible(),
    );
    await md.click({ button: "right" });
    const actions = page.locator("#file-preview-menu");
    await actions.getByRole("menuitem", { name: "Open preview" }).waitFor();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    assert.deepEqual(await page.evaluate(() => window.downloads), [
      "/sample",
      "/sample/notes.md",
    ]);
    assert.equal(
      await page.evaluate(() => document.activeElement.dataset.localPath),
      "/sample/notes.md",
    );
    await md.click();
    await content.getByRole("heading", { name: "Sample" }).first().waitFor();
    assert.equal(await content.locator("script").count(), 0);
    await view.getByRole("button", { name: "Source", exact: true }).click();
    assert.equal(
      await content.locator("code").textContent(),
      await page.evaluate(() => window.article),
    );
    await page.evaluate(() =>
      window.preview.show({ path: paths.md, anchor: "sample-1" }),
    );
    assert.equal(
      await view
        .getByRole("button", { name: "Preview", exact: true })
        .getAttribute("aria-pressed"),
      "true",
    );
    assert(!(await page.locator("#file-preview-notice").isVisible()));
    const reads = await page.evaluate(() => window.reads.length);
    await page.keyboard.press("Control+g");
    const lineInput = view.getByLabel("Line or range", { exact: true });
    for (const invalid of ["2-1", "0", "1-999"]) {
      await lineInput.fill(invalid);
      await lineInput.press("Enter");
      assert.equal(await lineInput.getAttribute("aria-invalid"), "true");
    }
    await lineInput.fill("2–3");
    await lineInput.press("Enter");
    const sourceLine = content.locator("[data-line-target]");
    assert.match(await sourceLine.textContent(), /<script>literal<\/script>/);
    assert.equal(await lineLabel.innerText(), "Lines 2–3");
    assert.equal(await page.evaluate(() => window.reads.length), reads);
    assert.equal(
      await view
        .getByRole("button", { name: "Source", exact: true })
        .getAttribute("aria-pressed"),
      "true",
    );
    await page.keyboard.press("Control+g");
    assert.equal(await lineInput.inputValue(), "2–3");
    await lineInput.press("Escape");
    assert(await goTo.evaluate((el) => el === document.activeElement));
    assert(await view.isVisible());
    await view.getByRole("button", { name: "Preview", exact: true }).click();
    assert(await lineLabel.isHidden());
    await view.getByRole("button", { name: "Source", exact: true }).click();
    assert.equal(await lineLabel.innerText(), "Lines 2–3");
    await view.getByRole("button", { name: "Pop out", exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.pops), [
      "/sample/notes.md",
    ]);
    await view.getByRole("link", { name: "Parent directory" }).click();
    await view.getByRole("link", { name: /main\.rs/ }).waitFor();
    assert(await lineLabel.isHidden());
    await page.evaluate(() =>
      window.preview.show({ path: paths.code, line: 2, endLine: 3 }),
    );
    assert.equal(
      await content.locator("code").textContent(),
      await page.evaluate(() => window.program),
    );
    const mark = content.locator("[data-line-target]");
    assert.equal(
      await mark.textContent(),
      '    let x = "<a>";\r\n    // tail\r',
    );
    assert((await content.locator(".tool-token-keyword").count()) > 0);
    assert.equal(await content.locator("a").count(), 0);
    await page.evaluate(() => {
      void window.preview.show({ path: "/slow" });
      return window.preview.show({ path: paths.binary });
    });
    await page.evaluate(() => window.finishSlow());
    await content.getByText("Download this file", { exact: false }).waitFor();
    assert(await lineLabel.isHidden());
    assert(await page.evaluate(() => window.lastSignal.aborted));
    assert(
      !(await view
        .getByRole("button", { name: "Source", exact: true })
        .isVisible()),
    );
    await page.evaluate(() =>
      window.preview.show({ path: "/sample/capture.png" }),
    );
    const image = content.getByRole("img", {
      name: "capture.png",
      exact: true,
    });
    await image.waitFor();
    await page.waitForFunction(
      () => document.querySelector(".preview-image")?.naturalWidth === 1,
    );
    await view
      .getByRole("button", { name: "Download file", exact: true })
      .click();
    assert.equal(
      await page.evaluate(() => window.downloads.at(-1)),
      "/sample/capture.png",
    );
    await page.evaluate(() =>
      window.preview.show({ path: "/sample/drawing.svg" }),
    );
    assert.equal(await content.locator("img,svg,iframe").count(), 0);
    await content.getByText("Download this file", { exact: false }).waitFor();
    await page.evaluate(() => window.preview.show({ path: "/retry" }));
    await view
      .getByRole("alert")
      .getByText("Unavailable for this test")
      .waitFor();
    await view.getByRole("button", { name: "Retry" }).click();
    await content.getByText("Recovered", { exact: true }).waitFor();
    await page.evaluate(() => window.preview.show({ path: "~/sample" }));
    assert.equal(await md.getAttribute("data-local-path"), "/sample/notes.md");
    assert.equal(
      await view
        .getByRole("link", { name: "Parent directory" })
        .getAttribute("data-local-path"),
      "/",
    );
    await page.evaluate(() =>
      window.preview.show({ path: "~/sample/notes.md" }),
    );
    assert.equal(
      await page.evaluate(() => window.markdownPath),
      "/sample/notes.md",
    );
    await page.evaluate(() =>
      window.preview.show({ path: "~/sample/notes.md" }),
    );
    assert.equal(
      await page.evaluate(
        () => window.reads.filter((p) => p === "~/sample/notes.md").length,
      ),
      1,
    );
    const mobile = width <= 760;
    const wrap = view.getByRole("button", { name: "Wrap lines", exact: true });
    const wrapped = async () =>
      (await wrap.getAttribute("aria-pressed")) === "true";
    const font = (el) =>
      el.evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
    const clipped = (el) =>
      el.evaluate((e) => e.scrollWidth > e.clientWidth + 1);
    const desiredFont = mobile ? 18 : 21;
    await page.evaluate(() => window.preview.show({ path: "/long.ts" }));
    const code = content.locator(".preview-source code");
    assert.equal(await font(code), mobile ? 12 : 14);
    assert.equal(await wrapped(), mobile);
    assert.equal(await clipped(content), !mobile);
    await code.evaluate((e) => {
      window.sourceNode = e;
      const selection = getSelection();
      selection.selectAllChildren(e);
    });
    await wrap.focus();
    await wrap.press("Space");
    assert.equal(await wrapped(), !mobile);
    assert.equal(await clipped(content), mobile);
    await page.evaluate(() => {
      window.displayPrefs = {
        desktopViewerWrap: false,
        mobileViewerWrap: true,
        desktopViewerFontSize: 21,
        mobileViewerFontSize: 18,
      };
      window.preview.syncDisplay();
    });
    assert.equal(await font(code), desiredFont);
    assert.equal(await wrapped(), !mobile);
    assert(
      await code.evaluate(
        (e) =>
          e === window.sourceNode &&
          getSelection().getRangeAt(0).toString() === window.unbroken,
      ),
    );
    await page.evaluate(() => window.preview.show({ path: paths.md }));
    const fenced = content.locator(".rich pre");
    assert.equal(await font(fenced.locator("code")), desiredFont);
    assert.equal(await font(content.locator(".rich p")), desiredFont);
    assert(
      Math.abs(
        (await font(content.getByRole("heading").first())) - desiredFont * 1.07,
      ) < 0.1,
    );
    assert.equal(await clipped(fenced), mobile);
    assert.equal(await clipped(content.locator(".rich table")), mobile);
    assert.equal(await clipped(content), false);
    await view.getByRole("button", { name: "Source", exact: true }).click();
    assert.equal(await wrapped(), !mobile);
    await view.getByRole("button", { name: "Preview", exact: true }).click();
    assert.equal(await wrapped(), !mobile);
    await page.evaluate(() => window.preview.show({ path: paths.folder }));
    assert.equal(await font(content.locator("bdi").first()), desiredFont);
    await page.keyboard.press("Escape");
    await view.waitFor({ state: "hidden" });
    assert.equal(
      await page.evaluate(() => document.activeElement.id),
      "opener",
    );
    await page.locator("#opener").click();
    assert.equal(await wrapped(), mobile);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = process.argv.includes("--webkit")
    ? await webkit.launch()
    : await chromium.launch({
        executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
      });
  try {
    for (const w of [1280, 320]) await inspect(b, w);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
