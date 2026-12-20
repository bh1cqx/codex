const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const thread = "00000000-0000-4000-8000-000000000098";
const file = "/project", needle = "sample #+";
const rows = ["directory", "file", "symlink"].flatMap(kind =>
  Array.from({ length: 213 }, (_, i) => ({ name: `${needle} ${kind} ${i}`, kind })));
rows.push({ name: "readme", kind: "file" });

async function verify(browser, touch) {
  const context = await browser.newContext({
    viewport: { width: touch ? 320 : 1200, height: touch ? 550 : 800 }, hasTouch: touch, isMobile: touch,
  });
  try {
    await fixture([thread])(context);
    await context.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async value => { window.copiedLink = value; } },
    }));
    let legacy = false;
    await context.route("**/local-file/preview", async route => {
      const request = route.request(), { path } = request.postDataJSON(), headers = request.headers();
      const filter = Buffer.from(headers["x-codex-folder-filter"], "base64url").toString();
      const kind = headers["x-codex-folder-kind"] ?? "", cursor = headers["x-codex-folder-page"];
      const matches = (path === file ? rows : []).filter(row =>
        (legacy || !kind || row.kind === kind) && row.name.includes(filter));
      const offset = cursor === "nfYQ" ? 200 : 0;
      await route.fulfill({ json: {
        kind: "directory", path, name: path.split("/").pop(), size: null,
        entries: matches.slice(offset, offset + 200), truncated: matches.length > 200,
        page: { offset, total: matches.length, filter, ...(legacy ? {} : { kind }),
          previous: offset ? "pfYg" : null, next: offset + 200 < matches.length ? "nfYQ" : null },
      } });
    });
    const page = await context.newPage();
    const hit = el => touch ? el.tap() : el.click();
    const select = page.getByRole("combobox", { name: "Entry type" });
    const search = page.getByRole("searchbox", { name: "Filter folder names" });
    const links = page.locator(".preview-entries a"), meta = page.locator("#file-preview-meta");
    const url = new URL(origin);
    url.search = new URLSearchParams({ file, thread });
    url.hash = "token=test";
    await page.goto(url.href);
    await expect(select).toHaveValue("");
    await expect(meta).toContainText("of 640");
    await search.fill(needle);
    await select.focus();
    if (touch) await select.selectOption("file");
    else { await select.press("Home"); await select.press("ArrowDown"); await select.press("Enter"); }
    await expect(select).toHaveValue("file");
    await expect(meta).toContainText("of 213 matches");
    await expect(select).toBeFocused();
    assert.deepEqual(new Set(await page.locator(".preview-entries small").allTextContents()), new Set(["File"]));
    assert.equal(new URL(page.url()).searchParams.get("folderFilter"), needle);
    assert.equal(new URL(page.url()).searchParams.get("folderKind"), "file");
    const geometry = await select.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return { width: innerWidth, scroll: document.documentElement.scrollWidth, left: rect.left, right: rect.right, height: rect.height };
    });
    assert(geometry.scroll <= geometry.width && geometry.left >= 0 && geometry.right <= geometry.width);
    if (touch) assert(geometry.height >= 44);

    await hit(page.getByRole("link", { name: "Next page" }));
    await expect(meta).toContainText("201–213 of 213 matches");
    await hit(page.getByRole("button", { name: "Copy preview link" }));
    const copied = new URL(await page.evaluate(() => window.copiedLink));
    assert.deepEqual(Object.fromEntries(copied.searchParams),
      { view: "file", file, thread, folderFilter: needle, folderKind: "file", folderPage: "nfYQ" });
    assert.equal(copied.hash, "");
    const [popup] = await Promise.all([context.waitForEvent("page"), hit(page.getByRole("button", { name: "Pop out", exact: true }))]);
    await expect(popup.locator("#file-preview-meta")).toContainText("201–213 of 213 matches");
    await popup.goto(copied.href);
    await popup.reload();
    await expect(popup.getByRole("combobox", { name: "Entry type" })).toHaveValue("file");
    await expect(popup.locator(".preview-entries a")).toHaveCount(13);
    await popup.close();

    await select.selectOption("directory");
    await expect(meta).toContainText("1–200 of 213 matches");
    assert(!new URL(page.url()).searchParams.has("folderPage"));
    assert.match(await links.first().innerText(), /Folder$/);
    for (const link of [links.first(), page.getByRole("link", { name: "Parent directory" })]) {
      const fields = new URL(await link.getAttribute("href"), origin).searchParams;
      assert(!fields.has("folderKind") && !fields.has("folderPage") && !fields.has("folderFilter"));
    }
    await hit(links.first());
    await expect(select).toHaveValue("");
    await expect(page.locator(".preview-empty")).toHaveText("This folder is empty.");
    await page.goBack();
    await expect(select).toHaveValue("directory");
    await select.selectOption("symlink");
    await expect(links.first()).toContainText("Symbolic link");
    await search.fill("does not exist");
    await search.press("Enter");
    await expect(meta).toContainText("0 matches");
    await expect(page.locator(".preview-empty")).toHaveText("No entries match this filter.");
    await hit(page.getByRole("link", { name: "Clear filter" }));
    await expect(meta).toContainText("of 640");
    await expect(select).toHaveValue("");
    assert(!new URL(page.url()).searchParams.has("folderFilter"));

    legacy = true;
    url.searchParams.set("folderFilter", needle);
    url.searchParams.set("folderKind", "file");
    await page.goto(url.href);
    await expect(page.getByRole("status").filter({ hasText: "did not apply the entry type filter" })).toBeVisible();
    await expect(meta).toContainText("of 639");
    await expect(meta).not.toContainText("matches");
    await expect(select).toBeDisabled();
    await expect(search).toBeEnabled();
    url.searchParams.set("folderFilter", "absent");
    await page.goto(url.href);
    await expect(page.locator(".preview-empty")).toHaveText("No entries to show.");
    await expect(meta).toContainText("0 entries");
    await search.press("Enter");
    await expect(select).toBeHidden();
    await expect(meta).toContainText("0 matches");
    assert(!new URL(page.url()).searchParams.has("folderKind"));
  } finally { await context.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false, true]) await verify(browser, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
