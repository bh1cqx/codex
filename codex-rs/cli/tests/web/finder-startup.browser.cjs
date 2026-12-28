const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
const turn = {id:"turn-one", status:"completed", items:[
  {id:"prompt", type:"userMessage", content:[{type:"text", text:"Field survey"}]},
  {id:"answer", type:"agentMessage", text:"Quartz sample collected"},
]};
async function verify(browser, mode) {
  const page = await browser.newPage();
  const requests = [];
  let release, peer;
  const held = new Promise(resolve => { release = resolve; });
  try {
    await fixture(ids, ({id, method, params, peer:socket}) => {
      peer = socket;
      if (method === "thread/searchOccurrences") {
        peer.send(JSON.stringify({id, error:{code:-32601, message:"Unsupported browser request"}}));
      } else if (method === "thread/read" || method === "thread/resume") {
        peer.send(JSON.stringify({id, result:{
          thread:{id:params.threadId, name:"Fixture", cwd:"/project", canAcceptDirectInput:true, historyMode:"paginated"},
          initialTurnsPage:{data:[turn], nextCursor:null},
        }}));
      } else return false;
      return true;
    })(page);
    await page.route("**/session-finder.js*", async route => {
      requests.push(route.request().url());
      if (requests.length === 1) {
        await held;
        if (mode === "retry") return route.abort();
      }
      return route.fallback();
    });
    await page.goto(origin + "/#token=fixture");
    const row = id => page.locator(`.session-row[data-thread-id="${id}"]`);
    const dialog = page.locator("#navigator"), input = dialog.locator("#navigator-search");
    await row(ids[0]).click();
    await expect(page.getByText("Quartz sample collected", {exact:true})).toBeVisible();
    assert.equal(requests.length, 0);
    const switcher = mode === "shortcut" || mode === "switch hover";
    const outline = mode === "outline";
    if (mode === "switch hover" || mode === "find focus") {
      const trigger = page.locator(switcher ? "#switch-session" : "#find-prompt");
      await trigger.dispatchEvent("pointermove", { pointerType: "touch" });
      assert.equal(requests.length, 0);
      if (switcher) await trigger.hover();
      else {
        await page.keyboard.press("Tab");
        await trigger.focus();
      }
      await expect.poll(() => requests.length).toBe(1);
      await expect(dialog).toBeHidden();
      await trigger.press("Enter");
    } else if (switcher) await page.keyboard.press("Control+k");
    else if (outline) {
      await page.locator("#thread-actions").click();
      await page.getByRole("menuitem", {name:"Turn outline", exact:true}).click();
    } else await page.locator("#find-prompt").click();
    const query = switcher ? "Fixture 1" : outline ? "Field" : "Quartz";
    await page.keyboard.type(query);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(query);
    await expect(dialog).toHaveAccessibleName(switcher ? "Switch sessions" : outline ? "Turn outline" : "Search this conversation");
    await expect.poll(() => requests.length).toBe(1);
    if (mode === "composition") await input.dispatchEvent("compositionstart");
    if (mode === "focus") await dialog.getByRole("button", {name:"Close search"}).focus();
    if (mode === "cancel") await page.keyboard.press("Escape");
    if (mode === "switch") {
      await dialog.getByRole("button", {name:"Close search"}).click();
      await row(ids[1]).click();
    }
    if (mode === "account") peer.send(JSON.stringify({method:"account/updated", params:{}}));
    const cancelled = ["cancel", "switch", "account"].includes(mode);
    if (cancelled) await expect(dialog).toBeHidden();
    release();
    if (cancelled) {
      await page.locator("#switch-session").click();
      await expect(dialog).toHaveAccessibleName("Switch sessions");
      await expect(input).toHaveValue("");
    } else {
      if (mode === "retry") {
        const retry = dialog.getByRole("button", {name:"Retry loading search"});
        await expect(retry).toBeVisible();
        await expect(input).toHaveValue(query);
        await retry.click();
      }
      if (mode === "composition") {
        await expect(dialog.getByText("Loading search…", {exact:true})).toBeHidden();
        await input.dispatchEvent("compositionend");
      }
      const result = dialog.getByRole("option").filter({hasText:switcher ? "Fixture 1" : outline ? "Field survey" : "Quartz sample collected"}).first();
      await expect(result).toBeVisible();
      await expect(input).toHaveValue(query);
      if (mode === "focus") await expect(dialog.getByRole("button", {name:"Close search"})).toBeFocused();
      else await expect(input).toBeFocused();
    }
    assert.equal(requests.length, mode === "retry" ? 2 : 1);
    if (mode === "retry") assert.notEqual(requests[0], requests[1]);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  } catch (error) {
    throw new Error(`First finder open during ${mode}`, {cause:error});
  } finally {
    release();
    await page.close();
  }
}

(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch();
  try {
    for (const mode of ["cancel", "switch", "focus", "retry", "shortcut", "outline", "composition", "account", "switch hover", "find focus"]) await verify(browser, mode);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
