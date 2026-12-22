const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, width, height, touch) {
  const page = await browser.newPage({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
  const hit = choice => touch ? choice.tap() : choice.click();
  const panel = page.locator("#workspace-terminal"), reader = page.locator("#terminal-output-dialog");
  const field = reader.locator("#terminal-output-text"), download = reader.getByRole("button", { name: "Download terminal output" });
  const menu = reader.getByRole("menu"), all = menu.getByRole("menuitem", { name: "All output" });
  const selected = menu.getByRole("menuitem", { name: "Selection" });
  const matching = menu.getByRole("menuitem", { name: "Matching lines" });
  const writes = [], downloads = [], errors = [];
  const wrapped = " e\u0301 🙂 " + "wrap ".repeat(24) + "End end";
  const excerpt = ["  café 資料", "", wrapped].join("\n");
  const original = "End at start\n" + excerpt + "\nEND\nreport.txt:2\npending\nEND\nend";
  let shell;
  function output(text) {
    shell.send(JSON.stringify({ method: "web/terminal/output", params: { data: Buffer.from(text).toString("base64") } }));
  }
  async function save(action, name, text) {
    const [file] = await Promise.all([page.waitForEvent("download"), action()]);
    assert.equal(file.suggestedFilename(), name);
    assert.deepEqual(await readFile(await file.path()), Buffer.from(text));
    await expect(menu).toBeHidden();
    await expect(download).toBeFocused();
  }
  async function select(text) {
    return field.evaluate((el, value) => {
      const start = el.value.indexOf(value);
      if (start < 0) throw Error("Expected text is missing");
      el.setSelectionRange(start, start + value.length, "backward");
      el.dispatchEvent(new Event("select", { bubbles: true }));
      return [start, start + value.length, el.selectionDirection];
    }, text);
  }
  try {
    page.on("pageerror", e => errors.push(e.message));
    page.on("download", file => downloads.push(file.suggestedFilename()));
    await page.addInitScript(() => {
      window.clipboardWrites = 0;
      Object.defineProperty(navigator, "clipboard", { value: { writeText() { window.clipboardWrites++; } } });
    });
    await fixture(["00000000-0000-4000-8000-000000000001"], ({ peer, id, method, params }) => {
      let result;
      if (method === "web/terminal/open") { shell = peer; result = { cwd: "/project", shell: "sh" }; }
      else if (method === "web/terminal/resize") result = {};
      else if (method === "web/terminal/write") { writes.push(params.data); result = {}; }
      else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await hit(page.getByRole("button", { name: "Toggle workspace terminal" }));
    await expect(panel.locator("#terminal-directory")).toHaveText("/project");
    await hit(panel.getByRole("button", { name: "Maximize terminal panel" }));
    const read = panel.getByRole("button", { name: "Read terminal output" });
    await hit(read);
    await expect(field).toHaveValue("");
    await hit(download);
    await expect(selected).toBeDisabled();
    await expect(matching).toBeHidden();
    await save(() => hit(all), "terminal-1.txt", "");
    await hit(reader.getByRole("button", { name: "Close", exact: true }));

    output("\x1b]2;report /project/example\x07\x1b[34m" + original.replaceAll("\n", "\r\n") + "\x1b[0m");
    await expect(panel.locator(".xterm-rows")).toContainText("pending");
    await hit(read);
    await expect(field).toHaveValue(original);
    const later = "end printed after opening";
    output("\r\n" + later);
    const expectedRange = await select(excerpt);
    if (touch) await hit(download); else await download.press("Enter");
    await expect(all).toBeFocused();
    await expect(selected).toBeEnabled();
    if (touch) {
      const box = await menu.boundingBox(), item = await selected.boundingBox();
      assert(box.x >= 0 && box.x + box.width <= width && box.y + box.height <= height);
      assert(item.height >= 44);
    }
    await save(() => hit(all), "terminal-1.txt", original);
    assert.deepEqual(await field.evaluate(el => [el.selectionStart, el.selectionEnd, el.selectionDirection]), expectedRange);

    await hit(download);
    await all.press("ArrowDown");
    await expect(selected).toBeFocused();
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    assert.equal(downloads.length, 2);
    await select("report.txt:2");
    await page.keyboard.up("Enter");
    await expect(menu).toBeVisible();
    assert.equal(downloads.length, 2);
    await selected.press("Escape");
    await expect(download).toBeFocused();
    await expect(reader).toBeVisible();
    await expect(reader.getByRole("button", { name: "Open file" })).toBeVisible();
    const bounds = await reader.evaluate(el => [el.clientWidth, el.scrollWidth]);
    assert(bounds[1] <= bounds[0] + 1, "Reader overflow at width " + width);
    await select(excerpt);
    await hit(download);
    if (touch) await save(() => hit(selected), "terminal-1-selection.txt", excerpt);
    else {
      await all.press("End");
      await save(() => selected.press("Enter"), "terminal-1-selection.txt", excerpt);
    }
    assert.deepEqual(await field.evaluate(el => [el.selectionStart, el.selectionEnd, el.selectionDirection]), expectedRange);
    await hit(download);
    await hit(field);
    await expect(menu).toBeHidden();

    await hit(reader.getByRole("button", { name: "Find in terminal output" }));
    const query = reader.getByRole("searchbox");
    await query.fill("end");
    await hit(download);
    await expect(matching).toBeVisible();
    if (!touch) {
      await all.press("End");
      await expect(matching).toBeFocused();
    }
    await save(() => touch ? hit(matching) : matching.press("Enter"),
      "terminal-1-matching-lines.txt", "End at start\n" + wrapped + "\nEND\npending\nEND\nend");
    await hit(reader.getByRole("button", { name: "One match per line" }));
    await hit(download);
    await save(() => hit(matching), "terminal-1-matching-lines.txt", "End at start\n" + wrapped + "\nEND\npending\nEND\nend");
    await hit(reader.getByRole("button", { name: "Whole words" }));
    await hit(reader.getByRole("button", { name: "Match case" }));
    await hit(download);
    await save(() => hit(matching), "terminal-1-matching-lines.txt", wrapped + "\nend");
    await hit(download);
    await matching.focus();
    await page.keyboard.down("Enter");
    await query.evaluate(el => {
      el.value = "café";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.keyboard.up("Enter");
    await expect(menu).toBeVisible();
    await save(() => hit(matching), "terminal-1-matching-lines.txt", "  café 資料\n");
    await query.fill("absent");
    await hit(download);
    await expect(matching).toBeHidden();
    await all.press("Escape");
    await expect(query).toBeVisible();
    await expect(query).toHaveValue("absent");
    await query.fill("end");
    await query.press("Escape");
    await hit(download);
    await expect(matching).toBeHidden();
    await all.press("Escape");
    await hit(reader.getByRole("button", { name: "Close", exact: true }));
    await hit(read);
    await expect(field).toHaveValue(original + "\n" + later);
    await hit(download);
    await all.press("Tab");
    await expect(menu).toBeHidden();
    await expect(reader).toBeVisible();
    assert.equal(downloads.length, 7);
    assert.equal(await page.evaluate(() => window.clipboardWrites), 0);
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const [width, height, touch] of [[1200, 800, false], [320, 400, true], [568, 320, true]]) await check(browser, width, height, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
