const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12,"0");
async function check(browser,touch) {
  const page = await browser.newPage({viewport:{width:touch?390:1200,height:800},isMobile:touch,hasTouch:touch});
  const list=page.locator("#session-list"), grouping=page.getByLabel("Group sessions"), query=page.locator("#query");
  const option=grouping.getByRole("option",{name:"Collapse agent branches",includeHidden:true}), count=page.locator("#catalog-match-count");
  const toggle=n=>list.locator('button[aria-controls="session-agent-children-'+id(n)+'"]');
  const entry=n=>list.locator("#session-entry-"+id(n)), row=n=>entry(n).locator(":scope > .session-face > .session-row");
  const hit=control=>touch?control.tap():control.click();
  let socket,foreign=false;
  const rows=[[1,"Build notes"],[2,"Research",1,"/root/research"],[3,"Details",2,"/root/research/deep"],
    [4,"Other work"],[5,"Review",4,"/root/review"],[6,"Archive",5,"/root/review/older"],[7,"New account"]].map(([n,name,parent,agent])=>({
    id:id(n),name,cwd:n<4?"/work/Alpha":"/work/Beta",status:{type:"idle"},historyMode:"legacy",canAcceptDirectInput:!parent,
    updatedAt:100-n,ephemeral:false,source:parent?{subAgent:{thread_spawn:{parent_thread_id:id(parent),agent_path:agent}}}:"cli",
    ...(parent&&{parentThreadId:id(parent),threadSource:"subagent"}),
  }));
  const writes=[],errors=[];
  async function collapse(expectedGrouping) {
    await expect(option).toBeEnabled();await grouping.selectOption("collapse-agents");
    await expect(grouping).toHaveValue(expectedGrouping);await expect(option).toBeDisabled();
  }
  try {
    page.on("pageerror",e=>errors.push(e.message));
    await fixture([],({id:request,method,params,peer})=>{
      const reply=result=>peer.send(JSON.stringify({id:request,result}));
      if(method==="initialize"){socket??=peer;reply({userAgent:"codex/0.177.4"});}
      else if(method==="thread/list"){
        const kinds=params.sourceKinds||[];
        reply({data:rows.filter(t=>(!foreign||t.id===id(7)) && !params.archived && !params.sectionId && !params.attachedToThreadId &&
          (!params.cwd||t.cwd===params.cwd) && (!params.parentThreadId||t.parentThreadId===params.parentThreadId) &&
          (!params.includedThreadIds||params.includedThreadIds.includes(t.id)) && (t.parentThreadId?
            kinds.includes("subAgentThreadSpawn")||kinds.includes("subAgent"):!kinds.length||kinds.includes("cli"))),nextCursor:null});
      }else{if(["thread/start","thread/resume","thread/fork","turn/start","turn/steer"].includes(method))writes.push(method);return false;}
      return true;
    })(page);
    await page.goto(origin+"/#token=test");await expect(toggle(1)).toHaveAttribute("aria-expanded","false");await expect(option).toBeDisabled();
    for(const n of [1,2,4,5])await hit(toggle(n));await expect(entry(3)).toBeVisible();await expect(entry(6)).toBeVisible();
    await hit(page.locator("#select-sessions"));await row(1).press("Space");await expect(entry(1)).toHaveAttribute("data-selected","");
    await collapse("recent");await expect(list.locator(".agent-children .session-row")).toHaveCount(0);await expect(entry(1)).toHaveAttribute("data-selected","");
    await hit(page.locator("#select-sessions"));
    // Reset a remembered nested expansion even when its ancestor is already closed.
    await hit(toggle(1));await expect(toggle(2)).toHaveAttribute("aria-expanded","false");await hit(toggle(2));await hit(toggle(1));
    await collapse("recent");await hit(toggle(1));await expect(toggle(2)).toHaveAttribute("aria-expanded","false");
    await hit(toggle(2));await hit(toggle(4));await hit(toggle(5));await grouping.selectOption("directory");
    const beta=list.locator(".group-toggle").filter({hasText:"Beta"});
    await hit(beta);await expect(beta).toHaveAttribute("aria-expanded","false");await collapse("directory");
    await expect(beta).toHaveAttribute("aria-expanded","false");await hit(beta);await expect(toggle(4)).toHaveAttribute("aria-expanded","false");
    await hit(toggle(4));await expect(toggle(5)).toHaveAttribute("aria-expanded","false");await hit(toggle(5));await hit(toggle(1));await hit(toggle(2));
    // A directory filter affects only its current families.
    await hit(entry(1).locator(":scope > .session-face > .row-more"));await hit(page.getByRole("menuitem",{name:"Filter to this directory"}));
    await expect(toggle(4)).toHaveCount(0);await collapse("directory");await hit(page.locator("#clear-directory"));
    await expect(toggle(4)).toHaveAttribute("aria-expanded","true");await expect(toggle(5)).toHaveAttribute("aria-expanded","true");
    await expect(toggle(1)).toHaveAttribute("aria-expanded","false");
    // Search keeps the same query and match count while its matching ancestry folds.
    await query.fill("/root/research/deep");await expect(entry(3)).toBeVisible();await expect(count).toHaveAttribute("data-count","1");
    await collapse("directory");await expect(query).toHaveValue("/root/research/deep");await expect(count).toHaveAttribute("data-count","1");await expect(entry(3)).toHaveCount(0);
    await hit(toggle(1));await expect(toggle(2)).toHaveAttribute("aria-expanded","false");await hit(toggle(2));await expect(entry(3)).toBeVisible();
    await query.fill("Build notes");await expect(toggle(1)).toHaveAttribute("aria-expanded","false");await expect(option).toBeDisabled();
    await hit(toggle(1));await hit(toggle(2));await hit(toggle(1));await collapse("directory");
    await hit(toggle(1));await expect(toggle(2)).toHaveAttribute("aria-expanded","false");await expect(count).toHaveAttribute("data-count","1");
    await query.fill("");await expect(toggle(4)).toHaveAttribute("aria-expanded","true");
    foreign=true;socket.send(JSON.stringify({method:"account/updated",params:{}}));await expect(entry(7)).toBeVisible();
    await expect(toggle(1)).toHaveCount(0);await expect(option).toBeDisabled();
    const currentMode=await grouping.inputValue();
    await grouping.evaluate(node=>{node.value="collapse-agents";node.dispatchEvent(new Event("change",{bubbles:true}));});
    await expect(grouping).toHaveValue(currentMode);await expect(entry(7)).toBeVisible();await expect(option).toBeDisabled();
    assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
  } finally {await page.close();}
}
(async()=>{const browser=await (process.argv.includes("--webkit")?webkit:chromium).launch();
  try{for(const touch of [false,true])await check(browser,touch);}finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
