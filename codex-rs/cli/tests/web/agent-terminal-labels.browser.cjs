const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12,"0");
const normal = "Open ringing terminal for /root/review in Release review";
async function check(browser, touch, sharedDirectory) {
  const page = await browser.newPage({viewport:{width:touch ? 390 : 1200,height:800},isMobile:touch,hasTouch:touch});
  const dirs = ["/projects/Project A",sharedDirectory ? "/projects/Project A" : "/projects/Project B"];
  const rows = [1,2,3,4].map((n,i) => {
    const parent = i % 2 ? id(n-1) : null;
    return {id:id(n),name:parent ? "Review agent" : "Release review",cwd:dirs[Math.floor(i/2)],status:{type:"idle"},
      updatedAt:100-i,historyMode:"legacy",ephemeral:false,canAcceptDirectInput:!parent,
      source:parent ? {subAgent:{thread_spawn:{parent_thread_id:parent,agent_path:"/root/review"}}} : "cli",
      ...(parent && {parentThreadId:parent,threadSource:"subagent"})};
  });
  const list=page.locator("#session-list"),entry=n=>list.locator("#session-entry-"+id(n));
  const toggle=n=>list.locator('button[aria-controls="session-agent-children-'+id(n)+'"]');
  const quick=n=>toggle(n).locator("xpath=..").locator(":scope > .agent-bell-action > button");
  const panel=page.locator("#workspace-terminal"),hide=panel.locator("#terminal-hide");
  const hit=control=>touch ? control.tap() : control.click();
  const shells=[],writes=[],errors=[]; let rpc;
  async function named(n,label) {
    await expect(quick(n)).toHaveAccessibleName(label);
    await expect(quick(n)).toHaveAttribute("title",label);
  }
  function ring(i) {
    shells[i].peer.send(JSON.stringify({method:"web/terminal/output",params:{data:Buffer.from("Ready\x07\r\n").toString("base64")}}));
  }
  try {
    page.on("pageerror", e=>errors.push(e.message));
    await fixture([],({id:request,method,params,peer})=>{
      const reply=result=>peer.send(JSON.stringify({id:request,result}));
      if(method==="initialize"){rpc??=peer;reply({userAgent:"codex/0.177.4"});}
      else if(method==="thread/list"){
        const kinds=params.sourceKinds||[];
        reply({data:rows.filter(row=>!params.archived && !params.sectionId && !params.attachedToThreadId &&
          (!params.includedThreadIds || params.includedThreadIds.includes(row.id)) && (!params.cwd || row.cwd===params.cwd) &&
          (!params.parentThreadId || params.parentThreadId===row.parentThreadId) &&
          (row.parentThreadId ? kinds.includes("subAgentThreadSpawn") || kinds.includes("subAgent") : !kinds.length || kinds.includes("cli"))),nextCursor:null});
      } else if(method==="web/terminal/open"){
        shells.push({peer,id:params.threadId});reply({shell:"sh",cwd:rows.find(row=>row.id===params.threadId).cwd});
      } else if(method==="web/terminal/resize" || method==="web/terminal/write")reply({});
      else { if(["thread/start","thread/resume","thread/fork","turn/start","turn/steer"].includes(method))writes.push(method);return false; }
      return true;
    })(page);
    await page.goto(origin+"/#token=test");
    for(const n of [1,3]){
      await expect(toggle(n)).toHaveAttribute("aria-expanded","false");await hit(toggle(n));
      await hit(entry(n+1).locator(":scope > .session-face > .row-more"));await hit(page.getByRole("menuitem",{name:"New terminal here",exact:true}));
      await expect.poll(()=>shells.at(-1)?.id).toBe(id(n+1)); await hit(hide); await hit(toggle(n));
    }
    ring(0); await named(1,normal);
    ring(1);
    const expected = sharedDirectory ? [normal+" · Project A · Session 00000001",normal+" · Project A · Session 00000003"] :
      [normal+" · Project A",normal+" · Project B"];
    await named(1,expected[0]); await named(3,expected[1]);
    await expect(entry(2)).toHaveCount(0); await expect(entry(4)).toHaveCount(0);
    await quick(1).focus();
    rows[2].name="Second review";rpc.send(JSON.stringify({method:"thread/name/updated",params:{threadId:id(3),threadName:rows[2].name}}));
    await named(1,normal); await named(3,"Open ringing terminal for /root/review in Second review");
    await expect(quick(1)).toBeFocused();
    rows[2].name="Release review";rpc.send(JSON.stringify({method:"thread/name/updated",params:{threadId:id(3),threadName:rows[2].name}}));
    await named(1,expected[0]); await named(3,expected[1]);
    if(!sharedDirectory){
      await page.locator("#grouping").selectOption("directory");
      const group=list.locator(".group-toggle").filter({hasText:"Project B"});
      await hit(group); await expect(quick(3)).toBeHidden(); await named(1,normal);
      await hit(group); await named(1,expected[0]); await named(3,expected[1]);
      await page.locator("#grouping").selectOption("recent");
      await hit(entry(1).locator(":scope > .session-face > .row-more"));await hit(page.getByRole("menuitem",{name:"Filter to this directory"}));
      await named(1,normal);await expect(quick(3)).toHaveCount(0);
      await hit(page.locator("#clear-directory"));await named(1,expected[0]);
    }
    await hit(list.getByRole("button",{name:expected[1],exact:true})); await expect(panel.locator("#terminal-tabs")).toHaveValue("2");
    await hit(hide);await named(1,normal);await expect(quick(3)).toHaveCount(0);
    await hit(list.getByRole("button",{name:normal,exact:true}));await expect(panel.locator("#terminal-tabs")).toHaveValue("1");
    await expect(page.locator("#terminal-bell-status")).toBeEmpty();await hit(hide);await expect(quick(1)).toHaveCount(0);
    assert.equal(shells.length,2);assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
  } finally {await page.close();}
}
(async()=>{
  const b=await (process.argv.includes("--webkit")?webkit:chromium).launch();
  try { for(const touch of [false,true]) for(const shared of [false,true]) await check(b,touch,shared); } finally {await b.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
