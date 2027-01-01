const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const revised = "Compare the revised totals.";
const answer = "The revised totals agree.";
const items = [
  {type:"userMessage",id:"first",content:[{type:"text",text:"Prepare the first draft."}]},
  {type:"mcpToolCall",id:"log",server:"examples",tool:"read_build_log",status:"completed",arguments:{},result:{content:[{type:"text",text:"Example build output."}]}},
  {type:"userMessage",id:"steer",content:[{type:"text",text:revised}]},
  {type:"agentMessage",id:"answer",text:answer,phase:"final_answer"},
];

async function check(browser, width, touch, olderGateway) {
  const p = await browser.newPage({viewport:{width,height:760},isMobile:touch,hasTouch:touch});
  const calls = [], errors = [];
  const rows = ["Revised totals notes", "Saved review", "Interactive review", "Another session", "Working review"].map((name,i) => ({
    id:id(i+1),name,cwd:"/workspace",updatedAt:20-i,historyMode:"legacy",
    status:i===4 ? {type:"active",activeFlags:[]} : {type:"idle"},
    source:[1,2,4].includes(i) ? {subAgent:{thread_spawn:{parent_thread_id:id(1),agent_path:"/root/review_"+i}}} : "cli",
    canAcceptDirectInput:i!==1 && i!==4,
  }));
  const hit = el => touch ? el.tap() : el.click();
  try {
    p.on("pageerror", e => errors.push(e.name));
    await fixture([], ({id:seq,method,params,peer}) => {
      const send = result => peer.send(JSON.stringify({id:seq,result}));
      calls.push([method,params?.threadId]);
      if (method === "initialize") send({userAgent:"codex/0.177.4"});
      else if (method === "thread/loaded/list") send({data:[id(3),id(5)],nextCursor:null});
      else if (method === "thread/list") {
        const kinds=params.sourceKinds || [];
        send({data:rows.filter(row=>!params.sectionId && !params.archived &&
          (!params.includedThreadIds || params.includedThreadIds.includes(row.id)) &&
          (kinds.length ? kinds.includes(row.source==="cli"?"cli":"subAgent") ||
            (row.source!=="cli" && kinds.includes("subAgentThreadSpawn")) : row.source==="cli")),nextCursor:null});
      } else if (method === "web/catalog/latestTurnPreview") {
        if (olderGateway) peer.send(JSON.stringify({id:seq,error:{code:-32601,message:"Unsupported browser request"}}));
        else {
          assert.equal(params.threadId,id(2));
          const compact=items.map(item=>item.type==="mcpToolCall"?{type:item.type,id:item.id}:item);
          send({catalogPreview:true,data:[{id:"saved-turn",status:"interrupted",items:compact,startedAt:1,completedAt:2}],nextCursor:null});
        }
      } else if (method === "thread/turns/list") {
        send({data:params.threadId===id(2) ? [{id:"saved-turn",status:"interrupted",items,itemsView:"full",startedAt:1,completedAt:2}] : [],nextCursor:null});
      } else if (method === "thread/search") send({data:[],nextCursor:null});
      else if (method === "thread/read" || method === "thread/resume") {
        send({thread:rows.find(r=>r.id===params.threadId),initialTurnsPage:{data:[{id:"saved-turn",status:"interrupted",items,itemsView:"full"}],nextCursor:null}});
      } else return false;
      return true;
    })(p);
    await p.goto(origin + "/#token=test");
    const list=p.locator("#session-list"),toggle=list.locator('button[aria-controls="session-agent-children-'+id(1)+'"]');
    await expect(toggle).toHaveAttribute("aria-expanded","false");
    await expect(toggle.locator(".agent-branch-issues")).toContainText("1 interrupted");
    const called = (method,n) => calls.some(([m,thread])=>m===method && thread===id(n));
    assert(called("web/catalog/latestTurnPreview",2));
    assert.equal(called("thread/turns/list",2),olderGateway);
    for (const n of [1,3,4,5]) {
      await expect.poll(()=>called("thread/turns/list",n)).toBe(true);
      assert(!called("web/catalog/latestTurnPreview",n));
    }
    const query=p.locator("#query"),row=list.locator('.session-row[data-thread-id="'+id(2)+'"]');
    await query.fill("revised totals");
    const parent = list.locator("#session-entry-" + id(1));
    await expect(parent).toHaveClass(/\bno-preview\b/);
    await expect(parent.locator(":scope > .session-face .snippet")).toBeHidden();
    await expect(row.locator(".snippet mark").first()).toBeVisible();
    if (width > 760) {
      const aligned = await row.evaluate(button =>
        button.querySelector(".identity").getBoundingClientRect().right <=
          button.querySelector(".snippet").getBoundingClientRect().left);
      assert(aligned, "The child title and its matching preview occupy separate columns");
    }
    await query.fill(revised);await expect(row).toBeVisible();
    await query.fill(answer);await expect(row).toBeVisible();await query.fill("");
    await expect(toggle).toHaveAttribute("aria-expanded","false");
    if(touch)await p.locator("#switch-session").tap();else await p.keyboard.press("Control+k");
    const finder=p.locator("#navigator[open]"),search=finder.locator("#navigator-search"),option=finder.locator('.navigator-option[data-color-session="'+id(2)+'"]');
    await search.fill(revised);await expect(option).toBeVisible();
    await search.fill("interrupted");await expect(option.getByText("Agent outcome · Interrupted")).toBeVisible();
    assert(!calls.some(([m])=>["thread/resume","thread/start","turn/start","turn/steer"].includes(m)));
    await hit(option);
    await expect.poll(()=>new URL(p.url()).searchParams.get("thread")).toBe(id(2));
    await expect(p.locator("#messages")).toContainText(answer);
    assert.deepEqual(errors,[]);
  } finally { await p.close(); }
}

async function checkAccountChange(browser) {
  const p = await browser.newPage();
  const parent = {id:id(20), name:"Current work", cwd:"/workspace", source:"cli", historyMode:"legacy", updatedAt:1, status:{type:"idle"}};
  const child = {...parent, id:id(21), name:"Review", source:{subAgent:{thread_spawn:{parent_thread_id:parent.id,agent_path:"/root/review"}}}};
  let socket, finishOld, current = false;
  try {
    await fixture([], ({id:seq,method,params,peer}) => {
      const send = result => peer.send(JSON.stringify({id:seq,result}));
      if (method === "initialize") { socket=peer; send({userAgent:"codex/0.177.4"}); }
      else if (method === "thread/list") {
        const kinds=params.sourceKinds || [];
        const owner = current ? {...parent,name:"New account catalog"} : parent;
        send({data:params.sectionId || params.archived ? [] : kinds.length ?
          kinds.some(k=>k.startsWith("subAgent")) ? [child] : [] : [owner],nextCursor:null});
      } else if (method === "web/catalog/latestTurnPreview") {
        const text=current ? "Current account reply" : "Previous account reply";
        const finish=()=>send({catalogPreview:true,data:[{id:"turn",status:"completed",items:[{id:"msg",type:"agentMessage",text}]}],nextCursor:null});
        if (current) finish(); else finishOld=finish;
      } else if (method === "thread/turns/list" || method === "thread/search") send({data:[],nextCursor:null});
      else return false;
      return true;
    })(p);
    await p.goto(origin + "/#token=test");
    await expect.poll(()=>typeof finishOld).toBe("function");
    current=true;
    socket.send(JSON.stringify({method:"account/updated",params:{}}));
    finishOld();
    await expect(p.locator('.session-row[data-thread-id="'+parent.id+'"] .row-title')).toHaveText("New account catalog");
    const query=p.locator("#query"),row=p.locator('.session-row[data-thread-id="'+child.id+'"]');
    await query.fill("Current account reply");
    await expect(row).toBeVisible();
    await query.fill("Previous account reply");
    await expect(row).toHaveCount(0);
  } finally { await p.close(); }
}

(async()=>{
  const browser=await (process.argv.includes("--webkit")?webkit:chromium).launch();
  try {
    await check(browser,1200,false,false);
    await check(browser,390,true,false);
    await check(browser,1200,false,true);
    await checkAccountChange(browser);
  }
  finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
