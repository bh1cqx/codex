const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function wordPoint(row, word) {
  return row.evaluate((el, word) => {
    let index = el.textContent.indexOf(word);
    if (index < 0) throw Error("Missing terminal word");
    index += 2;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (index < node.length) {
        const range = new Range();
        range.setStart(node, index); range.setEnd(node, index + 1);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }
      index -= node.length;
    }
    throw Error("Missing terminal cell");
  }, word);
}

async function verify(browser, width, height, touch) {
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
  page.setDefaultTimeout(8000);
  const shells = [], errors = [], turns = [];
  const hit = control => touch ? control.tap() : control.click();
  const output = (shell, text) => shell.peer.send(JSON.stringify({
    method: "web/terminal/output", params: { data: Buffer.from(text).toString("base64") },
  }));
  try {
    page.on("pageerror", error => errors.push(error.message));
    await fixture(["00000000-0000-4000-8000-000000000001"], ({ peer, id, method, params }) => {
      if (["turn/start", "turn/steer"].includes(method)) turns.push(method);
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "web/terminal/open") {
        const number = shells.length + 1;
        const s = { peer, sizes: [params], writes: [], closed: false };
        shells.push(s); peer.onClose(() => { s.closed = true; });
        reply({ cwd: "/project", shell: "sh" });
        output(s, Array.from({ length: 30 }, (_, i) => "history " + number + "/" + i).join("\r\n") +
          "\r\n" + (number === 1 ? "leftword" : "rightword") + " output\r\n$ ");
      } else if (method === "web/terminal/resize") {
        shells.find(s => s.peer === peer).sizes.push(params); reply({});
      } else if (method === "web/terminal/write") {
        shells.find(s => s.peer === peer).writes.push(Buffer.from(params.data, "base64").toString()); reply({});
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    const toggle = page.getByRole("button", { name: "Toggle workspace terminal" });
    const panel = page.locator("#workspace-terminal");
    const split = panel.getByRole("button", { name: "Split terminal view" });
    const divider = panel.getByRole("separator", { name: "Terminal pane size" });
    const tabs = panel.getByRole("combobox", { name: "Active terminal" });
    const pane = n => panel.locator("#terminal-pane-" + n);
    const rows = n => pane(n).locator(".xterm-rows");
    const field = n => pane(n).locator(".xterm-helper-textarea");
    const caption = n => pane(n).locator(".terminal-pane-name");
    const heightMatchesPanel = () => expect.poll(() => panel.evaluate(el =>
      Number(el.querySelector("#terminal-divider").getAttribute("aria-valuenow")) === Math.round(el.getBoundingClientRect().height)
    )).toBe(true);
    async function expectPair(first, second, focused) {
      await expect(pane(first)).toHaveAttribute("data-pane", "first");
      await expect(pane(second)).toHaveAttribute("data-pane", "second");
      await expect(tabs).toHaveValue(String(focused));
      await expect(field(focused)).toBeFocused();
    }
    await hit(toggle);
    await expect(rows(1)).toContainText("leftword output");
    await expect(split).toHaveAttribute("aria-pressed", "false");
    await expect(divider).toBeHidden(); await expect(caption(1)).toBeHidden();
    await hit(split); await expect(rows(2)).toContainText("rightword output");
    await expect(split).toHaveAttribute("aria-pressed", "true"); await expect(field(2)).toBeFocused();
    await expect(pane(1)).toBeVisible(); await expect(pane(2)).toBeVisible();
    await expect(divider).toHaveAttribute("aria-valuenow", "50");
    await heightMatchesPanel();
    const stacked = width < 560;
    await expect(divider).toHaveAttribute("aria-orientation", stacked ? "horizontal" : "vertical");
    const a = await pane(1).boundingBox(), b = await pane(2).boundingBox();
    assert(stacked ? a.y + a.height <= b.y && Math.abs(a.x - b.x) < 2
                   : a.x + a.width <= b.x && Math.abs(a.y - b.y) < 2);
    const key = stacked ? "rows" : "cols";
    const size = i => shells[i - 1].sizes.at(-1)[key];
    await expect.poll(() => Math.abs(size(1) - size(2))).toBeLessThanOrEqual(1);
    const original = [size(1), size(2)];
    assert(original.every(n => n >= (stacked ? 3 : 15)), width + "x" + height + " initial " + key + " " + original);
    if (touch && browser.browserType().name() === "chromium") {
      const device = await page.context().newCDPSession(page);
      const top = n => rows(n).locator(":scope > div").first().textContent();
      const before = await top(1), untouched = await top(2);
      const box = await rows(1).boundingBox();
      const x = box.x + box.width / 2, y = box.y + box.height / 5;
      const distance = Math.min(70, box.height * 0.6);
      async function swipe(start, delta) {
        await device.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: start }] });
        for (let i = 1; i <= 8; i++)
          await device.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: start + delta * i / 8 }] });
        await device.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      }
      await swipe(y, distance);
      await expect.poll(() => top(1)).not.toBe(before);
      assert.equal(await top(2), untouched);
      await expect(tabs).toHaveValue("2");
      assert(shells.every(shell => !shell.writes.length));
      await swipe(y + distance, -distance);
      await device.detach();
    }
    await divider.focus();
    for (let i = 0; i < 3; i++) await page.keyboard.press(stacked ? "ArrowDown" : "ArrowRight");
    const largest = Number(await divider.getAttribute("aria-valuemax"));
    await expect(divider).toHaveAttribute("aria-valuenow", String(Math.min(65, largest)));
    await expect.poll(() => size(1)).toBeGreaterThan(original[0]);
    await expect.poll(() => size(2)).toBeLessThan(original[1]);
    await divider.dblclick(); await expect(divider).toHaveAttribute("aria-valuenow", "50");
    const handle = await divider.boundingBox(), x = handle.x + handle.width/2, y = handle.y + handle.height/2;
    const dx = stacked ? 0 : -75, dy = stacked ? -24 : 0;
    if (touch && browser.browserType().name() === "chromium") {
      const device = await page.context().newCDPSession(page);
      await device.send("Input.dispatchTouchEvent", { type:"touchStart", touchPoints:[{x,y}] });
      await device.send("Input.dispatchTouchEvent", { type:"touchMove", touchPoints:[{x:x+dx,y:y+dy}] });
      await device.send("Input.dispatchTouchEvent", { type:"touchEnd", touchPoints:[] });
      await device.detach();
    } else {
      await page.mouse.move(x,y); await page.mouse.down(); await page.mouse.move(x+dx,y+dy,{steps:6}); await page.mouse.up();
    }
    await expect.poll(async () => Number(await divider.getAttribute("aria-valuenow"))).toBeLessThan(50);
    await divider.dblclick(); await expect(divider).toHaveAttribute("aria-valuenow", "50");

    output(shells[0], "\x1b]2;Build logs\x07\r\nleftword output\r\n$ ");
    await expect(caption(1)).toContainText("Build logs"); await expect(tabs).toHaveValue("2");
    await field(2).press("b");
    await expect.poll(() => shells[1].writes.join("")).toBe("b");
    await page.evaluate(async () => {
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
    });
    const word = await wordPoint(rows(1).locator(":scope > div").filter({ hasText: "leftword output" }).last(), "leftword");
    if (touch) { await page.touchscreen.tap(word.x,word.y); await page.touchscreen.tap(word.x,word.y); }
    else await page.mouse.dblclick(word.x,word.y);
    await expect(tabs).toHaveValue("1");
    await expect.poll(() => field(1).evaluate(el => {
      const clipboardData = new DataTransfer();
      el.dispatchEvent(new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }));
      return clipboardData.getData("text/plain");
    })).toBe("leftword");
    await hit(panel.getByRole("button", { name: "Find in terminal" }));
    await expect(panel.getByRole("searchbox")).toHaveValue("leftword");
    await hit(caption(2));
    await expect(panel.getByRole("searchbox")).toBeHidden(); await expect(field(2)).toBeFocused();
    await hit(caption(1)); await field(1).press("a");
    await expect.poll(() => shells.map(s => s.writes.join(""))).toEqual(["a","b"]);
    if (touch) {
      await hit(panel.getByRole("button", { name:"Control modifier" }));
      await hit(caption(2));
      await expect(panel.getByRole("button", { name:"Control modifier" })).toHaveAttribute("aria-pressed","false");
      await hit(caption(1));
      await expect(panel.getByRole("button", { name:"Control modifier" })).toHaveAttribute("aria-pressed","true");
      await field(1).press("c");
      await expect.poll(() => shells[0].writes.join("")).toBe("a\x03");
    }
    await field(1).press("Control+Shift+Backquote");
    await expect(rows(3)).toContainText("rightword output");
    await expect(pane(1)).toBeHidden(); await expect(pane(2)).toBeVisible();
    await expect(pane(3)).toHaveAttribute("data-pane","first");
    assert(!shells[0].closed);
    await tabs.selectOption("1"); await expect(pane(1)).toBeVisible(); await expect(pane(3)).toBeHidden();

    await hit(panel.getByRole("button", { name:"Hide terminal panel" })); await expect(panel).toBeHidden();
    await hit(toggle); await expect(pane(1)).toBeVisible(); await expect(pane(2)).toBeVisible();
    await divider.press(stacked ? "ArrowDown" : "ArrowRight");
    const originalShare = await divider.getAttribute("aria-valuenow");
    assert(Number(originalShare) > 50);
    await hit(caption(2));
    const priorWrites = shells.map(shell => shell.writes.join(""));
    await hit(split); await expect(split).toHaveAttribute("aria-pressed","false");
    await expect(split).toHaveAttribute("title", "Restore both terminal panes");
    await expect(pane(2)).toBeVisible(); await expect(pane(1)).toBeHidden();
    await heightMatchesPanel();
    assert(shells.every(s => !s.closed));
    await hit(split); await expectPair(1, 2, 2);
    await expect(divider).toHaveAttribute("aria-valuenow", originalShare);
    await hit(split); await tabs.selectOption("1"); await hit(split);
    await expectPair(1, 2, 1);
    await hit(caption(2)); await hit(split); await tabs.selectOption("3"); await hit(split);
    await expectPair(1, 3, 3);
    assert.equal(shells.length,3);
    assert.deepEqual(shells.map(shell => shell.writes.join("")), priorWrites);
    const rotated = stacked ? { width:900, height:560 } : { width:390, height:780 };
    await page.setViewportSize(rotated);
    await expect(divider).toHaveAttribute("aria-orientation", stacked ? "vertical" : "horizontal");
    await expect(divider).toHaveAttribute("aria-valuenow", "50");
    await divider.press(stacked ? "ArrowLeft" : "ArrowUp");
    await expect(divider).toHaveAttribute("aria-valuenow", "45");
    await page.setViewportSize({ width, height });
    await expect(divider).toHaveAttribute("aria-valuenow", originalShare);
    await page.setViewportSize(rotated); await expect(divider).toHaveAttribute("aria-valuenow", "45");
    await divider.dblclick(); await expect(divider).toHaveAttribute("aria-valuenow", "50");
    await page.setViewportSize({ width, height }); await expect(divider).toHaveAttribute("aria-valuenow", originalShare);
    if (touch) await hit(split);
    await hit(panel.getByRole("button", { name:"Close terminal", exact:true }));
    await expect(pane(3)).toHaveCount(0); await expect(divider).toBeHidden();
    await expect(tabs).toHaveValue("1"); await expect(field(1)).toBeFocused();
    await hit(split); await expect(pane(2)).toBeVisible();
    await hit(split);
    shells[0].peer.send(JSON.stringify({method:"web/terminal/exit",params:{exitCode:7}}));
    await expect(tabs.locator("option").first()).toContainText("(closed)");
    await hit(split); await expectPair(1, 2, 2);
    await expect(caption(1)).toContainText("(closed)"); await expect(tabs).toHaveValue("2");
    await hit(split);
    shells[1].peer.send(JSON.stringify({method:"web/terminal/accountChanged"}));
    await expect(panel).toBeHidden(); await expect(panel.locator(".terminal-screen")).toHaveCount(0);
    await hit(page.locator(".session-row").first());
    const composer = page.locator("#message");
    const terminalCommand = async view => {
      if (touch) await composer.tap();
      await composer.fill("/terminal " + view);
      if (touch) await page.locator("#send").tap(); else await composer.press("Enter");
    };
    await terminalCommand("single");
    await expect(panel.locator(".terminal-screen:not([hidden])")).toHaveCount(1);
    await expect.poll(() => shells.length).toBe(4);
    await terminalCommand("split");
    await expect(panel.locator(".terminal-screen:not([hidden])")).toHaveCount(2);
    await expect.poll(() => shells.length).toBe(5);
    await expect(composer).toHaveValue("");
    await expect(divider).toHaveAttribute("aria-valuenow", "50");
    await terminalCommand("single");
    await expect(panel.locator(".terminal-screen:not([hidden])")).toHaveCount(1);
    await terminalCommand("single"); await expect(tabs.locator("option")).toHaveCount(2);
    await terminalCommand("split"); await expectPair(4, 5, 5);
    await hit(panel.getByRole("button", {name: "Hide terminal panel"}));
    await terminalCommand("split"); await expect(divider).toBeVisible();
    await expect(tabs.locator("option")).toHaveCount(2);
    assert.equal(shells.length, 5);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth-innerWidth),0);
    assert.deepEqual(turns,[]); assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}

(async()=>{
  const browser=await (process.argv.includes("--webkit")?webkit:chromium).launch();
  try{
    await verify(browser,1280,820,false);
    await verify(browser,900,560,true);
    await verify(browser,390,780,true);
    await verify(browser,740,360,true);
    await verify(browser,320,400,true);
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
