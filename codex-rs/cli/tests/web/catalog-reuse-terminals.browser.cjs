const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2, 3].map(n => "00000000-0000-4000-8000-00000000000" + n);
async function verify(browser, touch) {
  const page = await browser.newPage({viewport:{width:touch ? 390 : 1280,height:780},hasTouch:touch,isMobile:touch});
  const threads = ids.map((id,i) => ({
    id, name: "Shared notes", cwd: "/shared", source: "cli", updatedAt: 3-i, ephemeral:false,
    status:{type:"idle"}, historyMode:"paginated", canAcceptDirectInput:true,
  }));
  const entry = id => page.locator("#session-entry-"+id), row = id => entry(id).locator(".session-row");
  const panel = page.locator("#workspace-terminal"), tabs = panel.locator("#terminal-tabs");
  const pane = n => panel.locator("#terminal-pane-"+n), field = n => pane(n).locator(".xterm-helper-textarea");
  const menu = page.locator("#row-menu"), actions = page.locator("#selection-actions");
  const item = name => menu.getByRole("menuitem",{name,exact:true});
  const show = item("Show existing terminals"), complete = item("Open missing terminal in split");
  const fresh = item("Open split terminals"), hit = el => touch ? el.tap() : el.click();
  const shells = [], resumes = [], turns = [];
  let delayed, main;
  const writes = () => shells.map(s=>s.input.join(""));
  async function check(ids) {
    await hit(page.locator("#select-sessions"));
    for (const id of ids) { await hit(row(id)); await expect(row(id)).toHaveAttribute("aria-pressed","true"); }
  }
  async function activate(el) {
    if (touch) await hit(el);
    else { await el.focus(); await page.keyboard.down("Enter"); await page.keyboard.down("Enter"); await page.keyboard.up("Enter"); }
  }
  try {
    await fixture(ids, ({peer,id,method,params}) => {
      const reply = result => peer.send(JSON.stringify({id,result}));
      if (method === "initialize") { main = peer; reply({userAgent:"codex/0.177.4"}); }
      else if (method === "thread/list") {
        let data = params.archived || params.sectionId || params.attachedToThreadId ||
          (params.sourceKinds?.length && !params.sourceKinds.includes("cli")) ? [] : threads.filter(t=>!t.archived);
        if (params.includedThreadIds) data = data.filter(t=>params.includedThreadIds.includes(t.id));
        reply({data,nextCursor:null});
      } else if (method === "web/terminal/open") {
        const n = shells.length+1, shell = {peer,owner:params.threadId,input:[]};
        shells.push(shell);
        const deliver = () => {
          reply({shell:"sh",cwd:"/shared"});
          const owner = params.threadId?.slice(-4) ?? "workspace";
          const history = "Shell "+n+" history\r\nOwner "+owner+"\r\n";
          peer.send(JSON.stringify({method:"web/terminal/output",params:{data:Buffer.from(history).toString("base64")}}));
        };
        if (n===2) delayed=deliver; else deliver();
      } else if (method==="web/terminal/write") {
        shells.find(s=>s.peer===peer).input.push(Buffer.from(params.data,"base64").toString()); reply({});
      } else if (method==="web/terminal/resize") reply({});
      else {
        if (method==="thread/resume") resumes.push(params.threadId);
        if (["turn/start","turn/steer","thread/queue/add"].includes(method)) turns.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin+"/#token=test"); await expect(row(ids[0])).toBeVisible();
    await check(ids.slice(0,2)); await hit(actions);
    await expect(show).toBeHidden(); await expect(complete).toBeHidden(); await expect(fresh).toBeVisible();
    await page.keyboard.press("Escape"); await hit(page.locator("#clear-session-selection"));
    const existing = touch ? ids[1] : ids[0], missing = touch ? ids[0] : ids[1];
    await hit(entry(existing).locator(".row-more")); await hit(item("New terminal here"));
    await expect(field(1)).toBeFocused(); await field(1).press("a");
    await hit(panel.locator("#terminal-hide"));
    await check([ids[1],ids[0]]); await hit(actions);
    await expect(show).toBeHidden(); await expect(complete).toBeVisible(); await expect(fresh).toBeVisible();
    await activate(complete); await expect.poll(()=>typeof delayed).toBe("function");
    await expect(field(1)).toBeFocused();
    await expect(pane(1)).toHaveAttribute("data-pane",touch?"second":"first");
    await expect(pane(2)).toHaveAttribute("data-pane",touch?"first":"second");
    assert.deepEqual(shells.map(s=>s.owner),[existing,missing]);
    assert.deepEqual(writes(),["a",""]);
    await tabs.selectOption("2"); await field(2).press("b"); assert.deepEqual(writes(),["a",""]);
    delayed(); await expect.poll(writes).toEqual(["a","b"]);
    const focused = touch ? 1 : 2;
    await tabs.selectOption(String(focused)); await hit(panel.locator("#terminal-split"));
    await expect(panel.locator("#terminal-split")).toHaveAttribute("aria-pressed","false");
    await hit(panel.locator("#terminal-hide")); await expect(actions).toBeFocused();
    const trigger = entry(ids[0]).locator(".row-more"); await hit(trigger);
    await expect(show).toBeVisible(); await expect(complete).toBeHidden(); await activate(show);
    await expect(field(focused)).toBeFocused(); await expect(panel.locator("#terminal-split")).toHaveAttribute("aria-pressed","true");
    assert.deepEqual(writes(),["a","b"]); assert.equal(shells.length,2);
    await hit(panel.locator("#terminal-hide")); await expect(trigger).toBeFocused();
    for (const id of ids.slice(0,2)) await expect(row(id)).toHaveAttribute("aria-pressed","true");

    // A parked, unrelated terminal stays available. Returning to the pair
    // focuses the first listed session when the active shell belongs elsewhere.
    await page.keyboard.press("Control+Shift+Backquote"); await expect(field(3)).toBeFocused(); await field(3).press("z");
    await hit(panel.locator("#terminal-hide")); await hit(actions); await activate(show);
    await expect(field(touch?2:1)).toBeFocused(); assert.deepEqual(writes(),["a","b","z"]);
    shells[0].peer.send(JSON.stringify({method:"web/terminal/exit",params:{exitCode:7}}));
    await hit(panel.locator("#terminal-hide")); await hit(actions); await activate(show);
    await tabs.selectOption("1"); await expect(panel.locator("#terminal-status")).toContainText("code 7");
    await expect(pane(1).locator(".xterm-rows")).toContainText("Shell 1 history");
    assert.equal(shells.length,3);

    await hit(panel.locator("#terminal-hide")); await hit(actions); await activate(fresh);
    await expect.poll(()=>shells.length).toBe(5); await expect(field(4)).toBeFocused();
    assert.deepEqual(new Set(shells.slice(3).map(s=>s.owner)),new Set(ids.slice(0,2)));
    for (const [i,id] of ids.slice(0,2).entries()) {
      await expect(pane(4+i)).toHaveAttribute("data-pane",i===0?"first":"second");
      await expect(pane(4+i).locator(".xterm-rows")).toContainText("Owner "+id.slice(-4));
    }
    await hit(panel.locator("#terminal-hide")); await hit(actions); const stale = await show.elementHandle();
    threads[0].archived = true; main.send(JSON.stringify({method:"thread/archived",params:{threadId:ids[0]}}));
    await expect(row(ids[0])).toHaveCount(0); await stale.evaluate(el=>el.click());
    await expect(panel).toBeHidden(); assert.equal(shells.length,5);
    assert.deepEqual(resumes,[]); assert.deepEqual(turns,[]);
  } finally { await page.close(); }
}
(async()=>{
  const browser=await (process.argv.includes("--webkit")?webkit:chromium).launch();
  try { for (const touch of [false,true]) await verify(browser,touch); }
  finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
