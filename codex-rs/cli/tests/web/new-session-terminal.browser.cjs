const assert = require("node:assert/strict");
const {chromium, webkit, expect} = require("playwright/test");
const {fixture, origin} = require("./row-actions.browser.cjs");

const session = "00000000-0000-4000-8000-000000000012";
const ticket = "00000000-0000-4000-8000-000000000023";
const cwd = "/workspace/Design notes Ω";

async function check(browser, width, touch, olderGateway = false, changeAccount = false, pending = "") {
  const p = await browser.newPage({viewport:{width,height:780},isMobile:touch,hasTouch:touch});
  const hit = el => touch ? el.tap() : el.click();
  const starts=[],prepared=[],opens=[],turns=[],errors=[];
  const preparing = Promise.withResolvers();
  let terminalPeer;
  const thread={id:session,cwd,name:"Design notes",source:"vscode",ephemeral:false,status:{type:"idle"},historyMode:"paginated",canAcceptDirectInput:true,updatedAt:5};
  try {
    p.on("pageerror",e=>errors.push(e.message));
    await fixture([],({peer,id,method,params})=>{
      const reply=result=>peer.send(JSON.stringify({id,result}));
      if(method==="initialize")reply({userAgent:"codex/0.177.4"});
      else if(method==="thread/start"){starts.push(params.cwd);reply({thread,model:"base",cwd});}
      else if(method==="thread/list")reply({data:[],nextCursor:null});
      else if(method==="thread/loaded/list")reply({data:starts.length?[session]:[],nextCursor:null});
      else if(method==="thread/read"||method==="thread/resume")reply({thread,initialTurnsPage:{data:[],nextCursor:null}});
      else if(method==="thread/turns/list")reply({data:[],nextCursor:null});
      else if(method==="web/terminal/prepareSession"){
        prepared.push(params);assert.deepEqual(params,{threadId:session});
        if (pending) preparing.resolve(() => reply({ticket}));
        else if(olderGateway)peer.send(JSON.stringify({id,error:{code:-32601,message:"Unsupported browser request"}}));
        else {
          if (changeAccount) peer.send(JSON.stringify({method:"account/updated",params:{}}));
          reply({ticket});
        }
      }else if(method==="web/terminal/open"){
        opens.push(params);
        assert.equal(params.threadId,session);
        assert.equal(params.sessionTicket,olderGateway?undefined:ticket);
        assert.equal(Object.hasOwn(params,"cwd"),false);
        reply({cwd,shell:"sh"});
      }else if(method==="web/terminal/write"||method==="web/terminal/resize")reply({});
      else{
        if(["turn/start","turn/steer","thread/queue/add"].includes(method))turns.push(method);
        return false;
      }
      return true;
    })(p);
    await p.goto(origin+"/#token=test");await expect(p.locator("#new-session")).toBeEnabled();
    await hit(p.locator("#new-session"));const form=p.locator("#dialog[open]");
    await form.getByLabel("Working directory (optional)").fill(cwd);
    await hit(form.getByRole("button",{name:"Create session",exact:true}));
    await expect.poll(()=>new URL(p.url()).searchParams.get("thread")).toBe(session);
    if (pending) await p.routeWebSocket("**/rpc", peer => {
      terminalPeer = peer;
      peer.onMessage(message => {
        const { id, method, params } = JSON.parse(message);
        if (method === "web/terminal/open") {
          opens.push(params);
          peer.send(JSON.stringify({id, result:{cwd, shell:"sh"}}));
        } else peer.send(JSON.stringify({id, result:{}}));
      });
    });
    await hit(p.locator("#thread-actions"));await hit(p.getByRole("menuitem",{name:"New terminal here",exact:true}));
    const panel=p.locator("#workspace-terminal");
    if (pending) {
      const release = await preparing.promise;
      await expect.poll(() => Boolean(terminalPeer)).toBe(true);
      assert.deepEqual(opens, []);
      if (pending === "close") {
        const closed = Promise.withResolvers();
        terminalPeer.onClose(() => closed.resolve());
        await hit(panel.getByRole("button", {name:"Close terminal",exact:true}));
        await expect(panel).toBeHidden();
        await closed.promise;
        release();
        assert.deepEqual(opens, []);
        assert.deepEqual(errors, []);
        return;
      }
      release();
    }
    if (changeAccount) {
      await expect.poll(()=>prepared.length).toBe(1);
      await expect.poll(async()=>await panel.isHidden() || /changed/.test(await panel.locator("#terminal-status").innerText())).toBe(true);
      assert.deepEqual(opens,[]);
      assert.deepEqual(turns,[]);
      assert.deepEqual(errors,[]);
      return;
    }
    await expect(panel.locator("#terminal-directory")).toHaveText(cwd);
    if (pending) assert.equal(opens[0].sessionTicket, ticket);
    await expect(panel.locator(".terminal-screen:not([hidden]) .xterm-helper-textarea")).toBeFocused();
    assert.deepEqual(starts,[cwd]);assert.equal(prepared.length,1);assert.equal(opens.length,1);
    await hit(panel.getByRole("button",{name:"Close terminal",exact:true}));await expect(panel).toBeHidden();
    assert.deepEqual(turns,[]);assert.deepEqual(errors,[]);
  }finally{await p.close();}
}

(async()=>{
  const browser=await (process.argv.includes("--webkit")?webkit:chromium).launch();
  try {
    await check(browser,1200,false);
    await check(browser,390,true);
    await check(browser,1200,false,true);
    await check(browser,390,true,false,true);
    await check(browser,1200,false,false,false,"ready");
    await check(browser,1200,false,false,false,"close");
  }
  finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1});
