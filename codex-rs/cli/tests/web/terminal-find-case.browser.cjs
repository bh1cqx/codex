const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, width, height, touch) {
  const page = await browser.newPage({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
  const hit = el => touch ? el.tap() : el.click();
  const panel = page.locator("#workspace-terminal"), live = panel.locator("#terminal-find");
  const query = live.locator("#terminal-find-query"), count = live.locator("#terminal-find-count");
  const matchCase = live.getByRole("button", { name: "Match case", exact: true });
  const reader = page.locator("#terminal-output-dialog"), field = reader.locator("#terminal-output-text");
  const readerCase = reader.getByRole("button", { name: "Match case", exact: true });
  const wholeWords = reader.getByRole("button", { name: "Whole words", exact: true });
  const term = reader.locator("#terminal-output-query"), found = reader.locator("#terminal-output-find-count");
  const word = reader.locator("#terminal-output-word"), input = panel.locator(".xterm-helper-textarea");
  const writes = [], errors = [];
  let socket;
  function output(text) {
    socket.send(JSON.stringify({ method: "web/terminal/output", params: { data: Buffer.from(text).toString("base64") } }));
  }
  try {
    page.on("pageerror", err => errors.push(err.message));
    await fixture(["00000000-0000-4000-8000-000000000001"], ({peer, id, method, params}) => {
      if (method === "web/terminal/open") {
        socket = peer;
        peer.send(JSON.stringify({id, result: {shell: "sh", cwd: "/project"}}));
      } else if (method === "web/terminal/resize" || method === "web/terminal/write") {
        if (method.endsWith("/write")) writes.push(Buffer.from(params.data, "base64").toString());
        peer.send(JSON.stringify({id, result: {}}));
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await hit(page.getByRole("button", { name: "Toggle workspace terminal" }));
    await expect(panel.locator("#terminal-directory")).toHaveText("/project");
    await hit(panel.getByRole("button", {name:"Maximize terminal panel"}));
    output("mixed Err[1]\r\nupper ERR[1]\r\nlower err[1]\r\nport report port_name PORT πport port\u0301 port.rs\r\n$ ");
    await expect(panel.locator(".xterm-rows")).toContainText("lower err[1]");
    await input.press("x");
    await expect.poll(() => writes.join("")).toBe("x");
    const find = panel.getByRole("button", {name:"Find in terminal",exact:true});
    await hit(find);
    await query.fill("ERR[1]");
    await expect(count).toHaveText(/of 3$/);
    await expect(matchCase).toHaveAttribute("aria-pressed","false");
    if (touch) await hit(matchCase);
    else {
      await matchCase.focus();
      await page.keyboard.down("Enter"); await page.keyboard.down("Enter");
      await expect(count).toHaveText(/of 3$/);
      await page.keyboard.up("Enter");
    }
    await expect(matchCase).toHaveAttribute("aria-pressed","true");
    await expect(count).toHaveText("1 of 1");
    await query.fill("eRR[1]");
    await expect(count).toHaveText("No matches");
    await query.fill("ERR[1]");
    await expect(count).toHaveText("1 of 1");
    await hit(panel.getByRole("button", {name:"Read terminal output",exact:true}));
    await expect(field).toBeFocused();
    await hit(reader.getByRole("button",{name:"Find in terminal output",exact:true}));
    await expect(term).toHaveValue("ERR[1]");
    await expect(readerCase).toHaveAttribute("aria-pressed","false");
    await expect(found).toHaveText(/of 3 · Line [123]/);
    await hit(readerCase);
    await expect(found).toHaveText("1 of 1 · Line 2");
    await expect(word).toHaveText("ERR[1]");
    await term.fill("Err[1]");
    await expect(found).toHaveText("1 of 1 · Line 1");
    await expect(word).toHaveText("Err[1]");
    await term.fill("eRR[1]");
    await expect(found).toHaveText("No matches");
    await expect(reader.locator("#terminal-output-next")).toBeDisabled();
    await term.fill("err[1]");
    await expect(found).toHaveText("1 of 1 · Line 3");
    output("\r\nlate err[1]");
    await expect(found).toHaveText("1 of 1 · Line 3");
    const box = await readerCase.boundingBox();
    assert(box.x >= 0 && box.x + box.width <= width && (!touch || box.height >= 44));
    await hit(reader.getByRole("button",{name:"Download terminal output",exact:true}));
    const [dl] = await Promise.all([page.waitForEvent("download"), hit(reader.getByRole("menuitem",{name:"Selection",exact:true}))]);
    assert.equal(dl.suggestedFilename(),"terminal-1-selection.txt");
    assert.deepEqual(await readFile(await dl.path()),Buffer.from("err[1]"));
    await term.fill("port");
    await expect(found).toHaveText("1 of 6 · Line 4");
    if (touch) await hit(wholeWords);
    else await wholeWords.press("Enter");
    await expect(wholeWords).toHaveAttribute("aria-pressed","true");
    await expect(found).toHaveText("1 of 2 · Line 4");
    await hit(readerCase);
    await expect(found).toHaveText("1 of 3 · Line 4");
    await term.press("Enter");
    await expect(word).toHaveText("PORT");
    const queryBox = await term.boundingBox(), fieldBox = await field.boundingBox();
    const controls = reader.locator(".terminal-output-search-controls button");
    for (const button of await controls.all()) {
      const box = await button.boundingBox();
      assert(box.x >= fieldBox.x - 1 && box.x + box.width <= fieldBox.x + fieldBox.width + 1);
      assert(!touch || (box.height >= 44 && box.width >= 44));
      if (width === 320) assert(queryBox.y + queryBox.height <= box.y);
    }
    if (width === 320) {
      assert(queryBox.width >= fieldBox.width - 1);
      const lineHeight = await field.evaluate(el => parseFloat(getComputedStyle(el).lineHeight));
      assert(fieldBox.height >= 3 * lineHeight);
    }
    await term.focus(); await term.press("Escape");
    await expect(readerCase).toBeHidden();
    await hit(reader.getByRole("button",{name:"Find in terminal output",exact:true}));
    await expect(readerCase).toHaveAttribute("aria-pressed","false");
    await expect(wholeWords).toHaveAttribute("aria-pressed","false");
    await expect(found).toHaveText(/of 7 · Line 4$/);
    await hit(reader.getByRole("button",{name:"Close",exact:true}));
    await expect(query).toHaveValue("ERR[1]");
    await expect(matchCase).toHaveAttribute("aria-pressed","true");
    await expect(count).toHaveText("1 of 1");
    await hit(matchCase);
    await expect(count).toHaveText(/of 4$/);
    await hit(matchCase);
    await hit(live.getByRole("button",{name:"Close terminal search",exact:true}));
    await hit(find);
    await expect(matchCase).toHaveAttribute("aria-pressed","false");
    assert.equal(writes.join(""),"x");
    assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const [width,height,touch] of [[1200,800,false],[320,400,true],[568,320,true]]) await check(browser,width,height,touch); }
  finally { await browser.close(); }
})().catch(error => {console.error(error);process.exitCode=1;});
