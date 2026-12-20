const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const thread = "00000000-0000-4000-8000-000000000097";
const name = "counts #3 + totals.TSV", file = "/project/" + name;
const contextFields = { thread, file, encoding: "iso-8859-1", previewBytes: "262144" };
const shareFields = { view: "file", ...contextFields, cell: "B3" };

function routeUrl(fields) {
  const url = new URL(origin);
  url.search = new URLSearchParams(fields);
  url.hash = "token=fixture";
  return url.href;
}

async function copy(page) {
  await page.evaluate(() => { window.copiedLink = null; });
  await page.getByRole("button", { name: "Copy preview link", exact: true }).click();
  await page.waitForFunction(() => window.copiedLink);
  return new URL(await page.evaluate(() => window.copiedLink));
}

async function verify(browser) {
  const context = await browser.newContext();
  try {
    context.setDefaultTimeout(8000);
    await fixture([thread])(context);
    await context.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async value => { window.copiedLink = value; } },
    }));
    const requests = [];
    await context.route("**/local-file/preview", async route => {
      const req = route.request(), { path, encoding } = req.postDataJSON();
      requests.push({ path, encoding, bytes: req.headers()["x-codex-preview-text-bytes"] });
      if (path === "/project") return route.fulfill({ json: {
        kind: "directory", path, name: "project", size: null, truncated: false, entries: [{ name, kind: "file" }],
      } });
      const text = "label\tvalue\na\t10\nb\t20\n";
      return route.fulfill({ json: {
        kind: "text", path, name: path.split("/").pop(), size: text.length, text, encoding, truncated: false,
      } });
    });
    const page = await context.newPage();
    const table = page.getByRole("table", { name, exact: true });
    await page.goto(routeUrl({ ...contextFields, cell: "b3", extra: "omit" }));
    await table.waitFor();
    const copied = await copy(page);
    assert.equal(copied.origin, origin);
    assert.equal(copied.hash, "");
    assert.deepEqual(Object.fromEntries(copied.searchParams), shareFields);

    const [popup] = await Promise.all([
      context.waitForEvent("page"), page.getByRole("button", { name: "Pop out", exact: true }).click(),
    ]);
    const detachedTable = popup.getByRole("table", { name, exact: true });
    await detachedTable.waitFor();
    assert.equal(new URL(popup.url()).searchParams.get("cell"), "B3");
    assert.equal(new URL(popup.url()).searchParams.get("view"), "file");
    await popup.goto(copied.href);
    await detachedTable.waitFor();
    await popup.reload();
    await detachedTable.waitFor();
    assert.deepEqual(Object.fromEntries((await copy(popup)).searchParams), shareFields);
    assert(requests.length >= 3);
    for (const request of requests) assert.deepEqual(request, { path: file, encoding: contextFields.encoding, bytes: contextFields.previewBytes });
    await popup.close();

    const parent = page.getByRole("link", { name: "Parent directory" });
    assert.equal(new URL(await parent.getAttribute("href"), origin).searchParams.has("cell"), false);
    await parent.click();
    const entry = page.locator(".preview-entries a");
    await entry.waitFor();
    assert.equal(new URL(await entry.getAttribute("href"), origin).searchParams.has("cell"), false);
    await page.goBack();
    await table.waitFor();
    assert.deepEqual(Object.fromEntries((await copy(page)).searchParams), shareFields);
    await page.goForward();
    await entry.waitFor();
    assert.equal(new URL(page.url()).searchParams.has("cell"), false);

    for (const [target, location] of [
      [file, { cell: "B3", line: "2", column: "1" }], [file, { cell: "A01" }],
      ["/project/notes.txt", { cell: "B3" }],
    ]) {
      await page.goto(routeUrl({ thread, file: target, ...location }));
      await page.locator("#file-preview-content :is(pre, table)").waitFor();
      const shared = (await copy(page)).searchParams;
      assert.equal(shared.has("cell"), false);
      assert.equal(shared.get("line"), location.line ?? null);
      assert.equal(shared.get("column"), location.column ?? null);
    }
    await page.locator("#file-preview-close").click();
    await page.locator("#file-preview").waitFor({ state: "hidden" });
    assert.equal(new URL(page.url()).searchParams.has("cell"), false);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { await verify(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
