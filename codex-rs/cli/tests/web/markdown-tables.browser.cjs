const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000087";
const wide = Array.from({ length: 60 }, (_, i) => `Station ${i + 1}`);
const line = (cells) => `| ${cells.join(" | ")} |`;
const table = (headers, values) =>
  [line(headers), line(headers.map(() => "---")), line(values)].join("\n");
const surrounded = (content, name) => [
  `[Before ${name}](https://example.test/before)`,
  content,
  `[After ${name}](https://example.test/after)`,
].join("\n\n");
const wideTable = surrounded(table(wide, wide.map((_, i) =>
  i === 0 ? "[Port guide](https://example.test/port)" : String(100 + i))), "stations");
const smallTable = surrounded([
  "Port | Units",
  ":--- | ---:",
  "| A | 12",
  "|| blank |",
  "B ||",
  "code | `a|b`",
  "| escaped | a\\|b |",
].join("\n"), "ports");
const markdown = wideTable + "\n\n" + smallTable;

async function focusIs(locator) {
  assert(await locator.evaluate((el) => el === document.activeElement));
}
async function checkKeys(page, body) {
  const region = body.getByRole("region", { name: "Scrollable table" });
  await region.waitFor();
  const inner = region.getByRole("link", { name: "Port guide" });
  const before = body.getByRole("link", { name: "Before stations" });
  const after = body.getByRole("link", { name: "After stations" });
  const fit = body.locator(".table-scroll").last();
  assert(await region.evaluate((el) => el.scrollWidth > el.clientWidth));
  assert(await fit.evaluate((el) => el.scrollWidth <= el.clientWidth));
  assert.equal(await region.getByRole("columnheader").count(), wide.length);
  assert.equal(await region.getByRole("cell").count(), wide.length);
  assert.equal(await fit.getAttribute("tabindex"), null);
  assert.deepEqual(await fit.locator("tbody tr").evaluateAll(rows =>
    rows.map(row => [...row.cells].map(cell => cell.textContent))), [
    ["A", "12"], ["", "blank"], ["B", ""], ["code", "a|b"], ["escaped", "a|b"],
  ]);

  await before.focus();
  await page.keyboard.press("Tab");
  await focusIs(region);
  assert(await region.evaluate((el) =>
    el.matches(":focus-visible") && getComputedStyle(el).outlineStyle !== "none"
  ));
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => document.activeElement.scrollLeft > 0);
  const right = await region.evaluate((el) => el.scrollLeft);
  await page.keyboard.press("ArrowLeft");
  await page.waitForFunction((x) => document.activeElement.scrollLeft < x, right);
  await page.keyboard.press("Tab");
  await focusIs(inner);
  await page.keyboard.press("Tab");
  await focusIs(after);
  await page.keyboard.press("Shift+Tab");
  await focusIs(inner);
  await page.keyboard.press("Shift+Tab");
  await focusIs(region);
  await page.keyboard.press("Shift+Tab");
  await focusIs(before);

  const smallBefore = body.getByRole("link", { name: "Before ports" });
  const smallAfter = body.getByRole("link", { name: "After ports" });
  await smallBefore.focus();
  await page.keyboard.press("Tab");
  await focusIs(smallAfter);
  await page.keyboard.press("Shift+Tab");
  await focusIs(smallBefore);
  return region;
}

async function check(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 390 : 1280, height: 800 },
    isMobile: phone, hasTouch: phone, reducedMotion: "reduce",
  });
  page.setDefaultTimeout(5500);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let socket, watch;
  let fileText = markdown;
  try {
    await fixture([id], ({ method, id: rid, params, peer }) => {
      let result;
      if (method === "thread/read" || method === "thread/resume") {
        socket = peer;
        result = {
          thread: { id, name: "Station readings", cwd: "/project", status: { type: "idle" }, canAcceptDirectInput: true },
          initialTurnsPage: { data: [{ id: "turn", status: "completed", items: [{
            id: "answer", type: "agentMessage", phase: "final_answer",
            text: "[Open report](report.md)\n\n" + markdown,
          }] }], nextCursor: null },
        };
      } else if (method === "web/filePreview/watch") {
        watch = params.watchId;
        result = {};
      } else return false;
      peer.send(JSON.stringify({ id: rid, result }));
      return true;
    })(page);
    await page.route("**/local-file/preview", (route) => route.fulfill({
      json: { kind: "text", path: "/project/report.md", name: "report.md", text: fileText,
        size: Buffer.byteLength(fileText), truncated: false },
    }));
    await page.goto(origin + "/?thread=" + id + "#token=fixture");
    const reply = page.locator('#messages [data-item-id="answer"]');
    const replyTable = await checkKeys(page, reply);
    await replyTable.focus();
    await page.keyboard.press("ArrowRight");
    const original = await replyTable.elementHandle();
    socket.send(JSON.stringify({ method: "item/agentMessage/delta", params: {
      threadId: id, turnId: "turn", itemId: "answer", delta: "\n\nThe report is ready.",
    } }));
    await reply.getByText("The report is ready.", { exact: true }).waitFor();
    assert(await original.evaluate((node) => document.activeElement === node && node.scrollLeft > 0));

    await reply.getByRole("link", { name: "Open report" }).click();
    const body = page.locator("#file-preview-content");
    await page.locator("#file-preview-rendered").click();
    const previewTable = await checkKeys(page, body);
    await previewTable.focus();
    const inFile = await previewTable.elementHandle();
    fileText += "\n\nChecked after loading.";
    socket.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId: watch } }));
    await body.getByText("Checked after loading.", { exact: true }).waitFor();
    assert(await inFile.evaluate((node) => node === document.activeElement));
    const previewLink = previewTable.getByRole("link", { name: "Port guide" });
    await previewLink.focus();
    fileText = fileText.replace("\n\n[After stations]", "\n" + line(wide.map(() => "new")) + "\n\n[After stations]");
    socket.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId: watch } }));
    await previewTable.getByRole("cell", { name: "new", exact: true }).first().waitFor();
    await focusIs(previewLink);
    await previewTable.focus();
    await page.keyboard.press("ArrowRight");
    fileText = fileText.replace("\n\n[After stations]", "\n" + line(wide.map(() => "later")) + "\n\n[After stations]");
    socket.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId: watch } }));
    await previewTable.getByRole("cell", { name: "later", exact: true }).first().waitFor();
    await focusIs(previewTable);

    // A refreshed file can replace a wide table with a fitting table.
    fileText = smallTable + "\n\nRead all ports.";
    socket.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId: watch } }));
    await body.getByText("Read all ports.", { exact: true }).waitFor();
    await body.getByRole("region", { name: "Scrollable table" }).waitFor({ state: "detached" });
    const scroller = body.locator(".table-scroll");
    assert.equal(await scroller.getAttribute("tabindex"), null);

    assert(await scroller.evaluate((el) => el.scrollWidth <= el.clientWidth));
    const moderate = Array.from({ length: 14 }, (_, index) => "S" + index);
    fileText = surrounded(table(moderate, moderate.map(() => "1")), "ports");
    socket.send(JSON.stringify({ method: "web/filePreview/changed", params: { watchId: watch } }));
    await body.getByRole("columnheader", { name: "S13", exact: true }).waitFor();
    await page.setViewportSize({ width: 320, height: 800 });
    await body.getByRole("region", { name: "Scrollable table" }).waitFor();
    const sameTable = await scroller.elementHandle();
    const beforeTable = body.getByRole("link", { name: "Before ports" });
    await beforeTable.focus();
    await page.keyboard.press("Tab");
    await focusIs(scroller);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForFunction((el) => el.isConnected && !el.hasAttribute("tabindex"), sameTable);
    await beforeTable.focus();
    await page.keyboard.press("Tab");
    await focusIs(body.getByRole("link", { name: "After ports" }));
    await page.setViewportSize({ width: 320, height: 800 });
    await body.getByRole("region", { name: "Scrollable table" }).waitFor();
    await beforeTable.focus();
    await page.keyboard.press("Tab");
    await focusIs(scroller);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const phone of [false, true]) await check(browser, phone);
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
