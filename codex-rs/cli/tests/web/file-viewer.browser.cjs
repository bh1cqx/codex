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
    const menu = app.match(
      /<div\b[^>]*\bid="file-preview-menu"[\s\S]*?<\/div>/,
    )[0];
    await fixture([])(page);
    await page.route(origin + "/viewer", (r) =>
      r.fulfill({
        contentType: "text/html",
        body: `<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><button id="opener">Open</button>${modal}${menu}`,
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
        async read(target, { signal }) {
          const path = target.path;
          window.reads.push(path);
          if (path === folder)
            return {
              path,
              name: "sample",
              kind: "directory",
              size: null,
              truncated: true,
              entries,
            };
          if (path === md) return text(path, window.article);
          if (path === code) return text(path, window.program);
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
        renderMarkdown(value) {
          const body = document.createElement("div"),
            h = document.createElement("h2"),
            p = document.createElement("p");
          h.textContent = "Sample";
          p.textContent = value;
          body.append(h, p);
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
    const content = page.locator("#file-preview-content");
    await page.locator("#opener").click();
    const md = view.getByRole("link", { name: /notes\.md/ });
    await md.waitFor();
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
    await content.getByRole("heading", { name: "Sample" }).waitFor();
    assert.equal(await content.locator("script").count(), 0);
    await view.getByRole("button", { name: "Source", exact: true }).click();
    assert.equal(
      await content.locator("code").textContent(),
      await page.evaluate(() => window.article),
    );
    await view.getByRole("button", { name: "Pop out", exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.pops), [
      "/sample/notes.md",
    ]);
    await view.getByRole("link", { name: "Parent directory" }).click();
    await view.getByRole("link", { name: /main\.rs/ }).waitFor();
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
    assert(await page.evaluate(() => window.lastSignal.aborted));
    assert(
      !(await view
        .getByRole("button", { name: "Source", exact: true })
        .isVisible()),
    );
    await page.evaluate(() => window.preview.show({ path: "/retry" }));
    await view
      .getByRole("alert")
      .getByText("Unavailable for this test")
      .waitFor();
    await view.getByRole("button", { name: "Retry" }).click();
    await content.getByText("Recovered", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await view.waitFor({ state: "hidden" });
    assert.equal(
      await page.evaluate(() => document.activeElement.id),
      "opener",
    );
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
