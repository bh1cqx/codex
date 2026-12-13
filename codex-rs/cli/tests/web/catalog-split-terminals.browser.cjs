const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, touch, legacy = false, sameDirectory = false) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1280, height: 780 }, hasTouch: touch, isMobile: touch,
  });
  const threads = ["Draft  notes", "Review files", "Other session"].map((name, i) => ({
    id: "00000000-0000-4000-8000-00000000000" + (i+1), name, cwd: "/workshop/" + i,
    source: "cli", status: {type:"idle"}, updatedAt: 3-i, historyMode: "paginated",
    canAcceptDirectInput: true, ephemeral: false,
  }));
  if (sameDirectory) threads[1].cwd = threads[0].cwd;
  const ids = threads.map(t => t.id), shells = [], turns = [];
  let releaseFirst, missing, mainPeer;
  const panel = page.locator("#workspace-terminal"), tabs = panel.locator("#terminal-tabs");
  const toolbar = page.locator("#selection-actions"), menu = page.locator("#row-menu");
  const action = menu.getByRole("menuitem", {name:"Open split terminals",exact:true});
  const row = i => page.locator("#session-entry-" + ids[i] + " .session-row");
  const pane = n => panel.locator("#terminal-pane-" + n);
  const field = n => pane(n).locator(".xterm-helper-textarea");
  const hit = button => touch ? button.tap() : button.click();
  const check = r => touch ? r.tap() : r.click({modifiers:["Control"]});
  try {
    await fixture(ids, ({peer,id,method,params}) => {
      const reply = result => peer.send(JSON.stringify({id,result}));
      if (method === "initialize") {
        mainPeer = peer;
        reply({userAgent:legacy ? "codex/0.169.0" : "codex/0.177.4"});
      } else if (method === "thread/list") {
        let data = params.archived || params.sectionId || params.attachedToThreadId ||
          (params.sourceKinds?.length && !params.sourceKinds.includes("cli")) ? [] : threads.filter(t=>!t.archived);
        if (params.includedThreadIds) data=data.filter(t=>params.includedThreadIds.includes(t.id));
        reply({data,nextCursor:null});
      } else if (method === "web/terminal/open") {
        const owner=threads.find(t=>t.id===params.threadId);
        assert.deepEqual(Object.keys(params).sort(),owner ? ["cols","rows","threadId"] : ["cols","rows"]);
        shells.push({owner:owner?.id,peer,input:[]});
        const finish=()=>{
          if (owner && owner.id===missing) peer.send(JSON.stringify({id,error:{code:-32000,message:"The session working directory is unavailable."}}));
          else reply({cwd:owner?.cwd || "/console",shell:"sh"});
        };
        if (!releaseFirst && owner===threads[0]) releaseFirst=finish;
        else finish();
      } else if (method === "web/terminal/write") {
        shells.find(s=>s.peer===peer).input.push(Buffer.from(params.data,"base64").toString());reply({});
      } else if (method === "web/terminal/resize") reply({});
      else {
        if (["thread/resume","turn/start","turn/steer","thread/queue/add"].includes(method)) turns.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin+"/#token=test");
    await row(0).focus();await page.keyboard.press("Control+Backquote");
    await expect(panel.locator("#terminal-directory")).toHaveText("/console");
    await field(1).focus();await page.keyboard.insertText("unfinished");
    await expect.poll(()=>shells[0].input.join("")).toBe("unfinished");
    await field(1).press("Control+Backquote");
    if (touch) await hit(page.getByRole("button",{name:"Select sessions",exact:true}));
    // Check in reverse order. The split should still follow the visible list.
    await check(row(1));await check(row(0));await hit(toolbar);
    if (legacy) {await expect(action).toBeHidden();assert.equal(shells.length,1);return;}
    await expect(action).toBeVisible();await page.keyboard.press("Escape");
    await check(row(2));await hit(toolbar);await expect(action).toBeHidden();
    await page.keyboard.press("Escape");await check(row(2));
    await hit(toolbar);
    if (touch) await hit(action); else await action.press("Enter");
    await expect.poll(()=>shells.length).toBe(3);
    await expect(tabs).toHaveValue("2");await expect(field(2)).toBeFocused();
    await expect(pane(2)).toHaveAttribute("data-pane","first");
    await expect(pane(3)).toHaveAttribute("data-pane","second");
    await expect(pane(2).locator(".terminal-pane-name")).toHaveText("Draft notes · 2");
    await expect(pane(3).locator(".terminal-pane-name")).toHaveText("Review files · 3");
    const box1=await pane(2).boundingBox(),box2=await pane(3).boundingBox();
    assert(touch ? box1.y+box1.height<=box2.y+1 : box1.x+box1.width<=box2.x+1);
    await page.keyboard.insertText("first pane");
    assert.deepEqual(shells.slice(1).map(s=>s.input.join("")),["",""]);
    if (touch) await hit(pane(3).locator(".terminal-pane-name"));
    releaseFirst();
    await expect.poll(()=>shells.find(s=>s.owner===ids[0]).input.join("")).toBe("first pane");
    await expect(field(touch ? 3 : 2)).toBeFocused();
    await expect(panel.locator("#terminal-directory")).toHaveText(threads[touch ? 1 : 0].cwd);
    await hit(pane(3).locator(".terminal-pane-name"));
    await page.keyboard.insertText("other pane");
    await expect.poll(()=>shells.find(s=>s.owner===ids[1]).input.join("")).toBe("other pane");
    await field(3).press("Control+Backquote");
    await expect(toolbar).toBeFocused();
    await expect(row(0)).toHaveAttribute("aria-pressed","true");await expect(row(1)).toHaveAttribute("aria-pressed","true");

    // Each checked row can also open the bulk menu. A missing first directory
    // leaves both original panes and the other new shell available.
    missing=ids[0];
    await hit(page.locator("#session-entry-"+ids[1]+" .row-more"));
    await hit(action);
    await expect(tabs).toHaveValue("4");await expect(tabs.locator("option:checked")).toContainText("(closed)");
    await expect(panel.locator("#terminal-status")).toContainText("unavailable");
    await hit(pane(5).locator(".terminal-pane-name"));
    await expect(panel.locator("#terminal-directory")).toHaveText(threads[1].cwd);
    await tabs.selectOption("1");await expect(field(1)).toBeFocused();
    assert.equal(shells[0].input.join(""),"unfinished");
    await field(1).press("Control+Backquote");
    await hit(toolbar);
    const stale = await action.elementHandle();
    threads[0].archived=true;
    mainPeer.send(JSON.stringify({method:"thread/archived",params:{threadId:ids[0]}}));
    await expect(row(0)).toHaveCount(0);
    await stale.evaluate(el=>el.click());await stale.dispose();
    assert.equal(shells.length,5);assert.deepEqual(turns,[]);
  } finally {await page.close();}
}
(async()=>{
  const browser=await (process.argv.includes("--webkit")?webkit:chromium).launch();
  try {
    for(const touch of [false,true])await verify(browser,touch);
    await verify(browser,false,true);
    await verify(browser,true,false,true);
  }
  finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
