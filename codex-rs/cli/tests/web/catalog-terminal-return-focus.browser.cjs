const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, width, height, touch) {
  const page=await browser.newPage({viewport:{width,height},hasTouch:touch,isMobile:touch});
  const ids=[1,2,3,4].map(n=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0"));
  const threads=ids.map((id,i)=>({id,name:"Session "+i,cwd:"/checkout",source:"cli",ephemeral:false,
    historyMode:"paginated",status:{type:"idle"},canAcceptDirectInput:true,updatedAt:40-i,createdAt:40-i}));
  const entry=i=>page.locator("#session-entry-"+ids[i]),row=i=>entry(i).locator(".session-row");
  const shortcut=i=>entry(i).locator(".row-terminal"),more=i=>entry(i).locator(".row-more");
  const panel=page.locator("#workspace-terminal"),hide=panel.locator("#terminal-hide"),kill=panel.locator("#terminal-kill");
  const field=n=>panel.locator("#terminal-pane-"+n+" .xterm-helper-textarea");
  const rows=page.locator("#session-list .session-row"),toggle=page.locator("#toggle-workspace-terminal");
  const hit=el=>touch?el.tap():el.click(),menu=name=>page.getByRole("menuitem",{name,exact:true});
  const shells=[],effects=[];let main;
  async function statusFilter(key) {
    const button=page.locator('#filters [data-filter="'+key+'"]');
    if (await button.isVisible()) await hit(button); else await page.locator("#more-filters").selectOption(key);
    await expect(button).toHaveAttribute("aria-pressed","true");
  }
  async function fresh(i,n) {
    await hit(more(i));await hit(menu("New terminal here"));
    await expect(field(n)).toBeFocused();await expect(panel.locator("#terminal-directory")).toHaveText("/checkout");
    await hit(hide);await expect(more(i)).toBeFocused();
  }
  try {
    await fixture(ids,({peer,id,method,params})=>{
      const reply=result=>peer.send(JSON.stringify({id,result}));
      if (method==="initialize") { main=peer;reply({userAgent:"codex/0.177.4"}); }
      else if (method==="thread/list") {
        let data=threads.filter(t=>!t.archived);
        if (params.archived||params.sectionId||params.attachedToThreadId||
          (params.sourceKinds?.length&&!params.sourceKinds.includes("cli"))) data=[];
        if (params.includedThreadIds) data=data.filter(t=>params.includedThreadIds.includes(t.id));
        reply({data,nextCursor:null});
      } else if (method==="web/terminal/open") {
        shells.push({peer,owner:params.threadId,input:[]});reply({shell:"sh",cwd:"/checkout"});
      } else if (method==="web/terminal/write") {
        shells.find(s=>s.peer===peer).input.push(Buffer.from(params.data,"base64").toString());reply({});
      } else if (method==="web/terminal/resize") reply({});
      else {
        if (["thread/resume","turn/start","turn/steer","thread/queue/add"].includes(method))effects.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin+"/#token=test");await expect(rows).toHaveCount(4);
    await hit(toggle);await expect(field(1)).toBeFocused();await hit(hide);
    for (const i of [0,1,2]) await fresh(i,i+2);
    await statusFilter("terminals");await expect(rows).toHaveCount(3);
    await hit(shortcut(1));await expect(field(3)).toBeFocused();await hit(kill);
    await expect(rows).toHaveCount(2);await hit(hide);await expect(shortcut(2)).toBeFocused();
    assert(await shortcut(2).evaluate(button=>{
      const box=button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2));
    }));

    // Open directly from the recovered control without typing into the shell.
    await page.keyboard.down("Enter");await page.keyboard.down("Enter");await expect(panel).toBeHidden();
    await page.keyboard.up("Enter");await expect(field(4)).toBeFocused();await hit(hide);
    await expect(shortcut(2)).toBeFocused();
    await hit(more(2));await hit(menu("Show session terminal"));await hit(kill);
    await expect(rows).toHaveCount(1);await hit(hide);await expect(more(0)).toBeFocused();

    // The last row disappears while an ordinary workspace shell remains open.
    await row(0).focus();await page.keyboard.press("Control+Backquote");await expect(field(2)).toBeFocused();
    await hit(kill);await expect(rows).toHaveCount(0);await hit(hide);
    const filter=page.locator('#filters [data-filter="terminals"]');
    await expect(await filter.isVisible()?filter:page.locator("#more-filters")).toBeFocused();
    await statusFilter("all");

    // A deliberately used search box remains the return destination.
    await fresh(0,5);await hit(shortcut(0));const query=page.locator("#query");
    await query.fill("Session");await query.evaluate(el=>el.setSelectionRange(1,4));await field(5).focus();
    await hit(hide);await expect(query).toBeFocused();
    assert.deepEqual(await query.evaluate(el=>[el.selectionStart,el.selectionEnd]),[1,4]);
    await query.fill("");await hit(shortcut(0));
    threads[0].archived=true;main.send(JSON.stringify({method:"thread/archived",params:{threadId:ids[0]}}));
    await expect(entry(0)).toHaveCount(0);await hit(hide);await expect(row(1)).toBeFocused();

    // A terminal account reset discards the stored catalog return destination.
    await row(1).focus();await page.keyboard.press("Control+Backquote");await expect(field(5)).toBeFocused();
    shells[4].peer.send(JSON.stringify({method:"web/terminal/accountChanged",params:{}}));
    await expect(panel).toBeHidden();await expect(toggle).toBeFocused();
    await fresh(1,6);await hit(shortcut(1));await expect(field(6)).toBeFocused();
    await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent("pagehide",{persisted:true})));
    await expect(panel).toBeHidden();await expect(row(1)).toBeFocused();
    assert.equal(shells.length,6);assert(shells.every(s=>s.input.length===0));assert.deepEqual(effects,[]);
  } finally { await page.close(); }
}
(async()=>{
  const browser=await (process.argv.includes("--webkit")?webkit:chromium).launch();
  try {
    for (const [width,height,touch] of [[1280,780,false],[390,780,true],[568,320,true]])
      await verify(browser,width,height,touch);
  }
  finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
