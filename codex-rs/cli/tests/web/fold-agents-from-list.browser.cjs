const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12,"0");
function sessions() {
  const rows = Array.from({length:45},(_,i)=>({
    id:id(i+1),name:"Workspace "+String(i+1).padStart(2,"0"),cwd:i%2?"/projects/B":"/projects/A",
    status:{type:"idle"},historyMode:"legacy",canAcceptDirectInput:true,source:"cli",ephemeral:false,updatedAt:1000-i,
  }));
  for(const [root,base] of [[5,100],[22,200]])for(let i=0;i<12;i++){
    const n=base+3*i,parent=id(root),branch="/root/worker_"+n;
    for(const [number,owner,agent] of [[n,parent,branch],[n+1,id(n),branch+"/first"],[n+2,id(n),branch+"/last"]]){
      rows.push({...rows[root-1],id:id(number),name:agent,updatedAt:200-number,canAcceptDirectInput:false,
        parentThreadId:owner,threadSource:"subagent",source:{subAgent:{thread_spawn:{parent_thread_id:owner,agent_path:agent}}}});
    }
  }
  return rows;
}
async function check(browser,width,height,touch) {
  const page=await browser.newPage({viewport:{width,height},hasTouch:touch,isMobile:touch});const rows=sessions();
  const list=page.locator("#session-list"),catalog=page.locator("#catalog"),group=page.locator("#grouping"),query=page.locator("#query");
  const jump=page.locator("#catalog-agent-fold"),filters=page.locator("#catalog-filter-jump");
  const toggle=n=>list.locator('button[aria-controls="session-agent-children-'+id(n)+'"]');
  const row=n=>list.locator('.session-row[data-thread-id="'+id(n)+'"]');
  const hit=node=>touch?node.tap():node.click();
  const errors=[],writes=[];
  async function onScreen(control) {
    return control.evaluate(el=>{
      const r=el.getBoundingClientRect(),pane=document.getElementById("catalog").getBoundingClientRect();
      const x=r.x+r.width/2,y=r.y+r.height/2;
      return r.width>0 && r.height>0 && y>=pane.top && y<=pane.bottom && el.contains(document.elementFromPoint(x,y));
    });
  }
  async function readDeep() {
    await row(235).focus();await row(235).evaluate(el=>el.scrollIntoView({block:"center"}));
    await expect.poll(()=>onScreen(row(235))).toBe(true);await expect(jump).toBeVisible();
  }
  try {
    page.on("pageerror",e=>errors.push(e.message));
    await fixture([],({id:request,method,params,peer})=>{
      const reply=result=>peer.send(JSON.stringify({id:request,result}));
      if(method==="initialize")reply({userAgent:"codex/0.177.4"});
      else if(method==="thread/list"){
        const kinds=params.sourceKinds||[];
        reply({data:rows.filter(t=>!params.archived&&!params.sectionId&&!params.attachedToThreadId&&
          (!params.includedThreadIds||params.includedThreadIds.includes(t.id))&&(!params.cwd||params.cwd===t.cwd)&&
          (!params.parentThreadId||params.parentThreadId===t.parentThreadId)&&(t.parentThreadId?
          kinds.includes("subAgentThreadSpawn")||kinds.includes("subAgent"):!kinds.length||kinds.includes("cli"))),nextCursor:null});
      }else{if(["thread/start","thread/fork","thread/resume","turn/start","turn/steer"].includes(method))writes.push(method);return false;}
      return true;
    })(page);
    await page.goto(origin+"/#token=test");await expect(toggle(5)).toHaveAttribute("aria-expanded","false");await expect(jump).toBeHidden();
    await hit(toggle(5));await hit(toggle(22));await hit(toggle(233));await readDeep();
    await expect(filters).toBeVisible();await expect.poll(()=>onScreen(jump)).toBe(true);assert(!await onScreen(group));
    await expect(jump).toHaveAccessibleName("Collapse agent branches");
    if(touch)assert((await jump.boundingBox()).height>=44);
    for(const flags of [{ctrlKey:true},{altKey:true},{metaKey:true},{isComposing:true},{keyCode:229},{repeat:true}]){
      await row(235).evaluate((el,extra)=>el.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",shiftKey:true,bubbles:true,cancelable:true,...extra})),flags);
      await expect(toggle(22)).toHaveAttribute("aria-expanded","true");
    }
    if(touch && height>600) {
      await row(235).evaluate(el=>el.blur());
      const box=await jump.boundingBox();await page.touchscreen.tap(box.x+box.width/2,box.y+box.height/2);
    } else if(touch)await hit(jump);else await row(235).press("Shift+ArrowLeft");
    await expect(toggle(22)).toHaveAttribute("aria-expanded","false");await expect(toggle(5)).toHaveAttribute("aria-expanded","false");
    await expect(row(235)).toHaveCount(0);await expect(toggle(22)).toBeFocused();await expect.poll(()=>onScreen(toggle(22))).toBe(true);
    assert(await catalog.evaluate(el=>el.scrollTop)>0);await expect(jump).toBeHidden();await expect(group).toHaveValue("recent");
    await group.selectOption("directory");await hit(toggle(22));await hit(toggle(233));await readDeep();
    const groups=page.locator("#catalog-group-jump");
    for (const control of [jump,groups,filters]) await expect.poll(()=>onScreen(control)).toBe(true);
    await hit(jump);await expect(toggle(22)).toHaveAttribute("aria-expanded","false");
    await expect(toggle(22)).toBeFocused();await expect(group).toHaveValue("directory");await expect.poll(()=>onScreen(toggle(22))).toBe(true);
    await group.selectOption("recent");
    await hit(toggle(22));await expect(toggle(233)).toHaveAttribute("aria-expanded","false");await hit(toggle(233));await readDeep();
    // A pointer release from a previous list scope cannot fold the new search results.
    await jump.dispatchEvent("pointerdown",{isPrimary:true,button:0});
    await query.evaluate(el=>{el.value="/root/worker_";el.dispatchEvent(new Event("input",{bubbles:true}));});
    await expect(toggle(5)).toHaveAttribute("aria-expanded","true");await readDeep();
    await jump.dispatchEvent("click",{detail:1});await expect(toggle(22)).toHaveAttribute("aria-expanded","true");
    const matches=await page.locator("#catalog-match-count").getAttribute("data-count");
    await row(235).press("Shift+ArrowLeft");await expect(toggle(22)).toBeFocused();await expect(toggle(22)).toHaveAttribute("aria-expanded","false");
    await expect(query).toHaveValue("/root/worker_");await expect(page.locator("#catalog-match-count")).toHaveAttribute("data-count",matches);
    await expect.poll(()=>onScreen(toggle(22))).toBe(true);await expect(jump).toBeHidden();
    assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
  } finally {await page.close();}
}
(async()=>{const b=await (process.argv.includes("--webkit")?webkit:chromium).launch();
  try{for(const [width,height,touch] of [[1200,800,false],[390,780,true],[320,500,true],[568,320,true]])await check(b,width,height,touch);}finally{await b.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
