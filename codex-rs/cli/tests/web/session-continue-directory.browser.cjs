const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const source = id(610), elsewhere = id(611), next = id(612);
const original = "/gallery/collections/current";
const destination = "/gallery/field-studies/東京/archived catalog/spring/inventory";
const trustRoot = "/gallery/field-studies/東京";
const otherDirectory = "/gallery/notes/inventory";
const method = "web/sessionDirectory/";
const history = [{ id: "saved-turn", status: "completed", items: [
  {id:"prompt",type:"userMessage",content:[{type:"text",text:"Which items are in the catalogue?"}]},
  {id:"reply",type:"agentMessage",phase:"final_answer",text:"The catalogue contains the spring inventory."},
]}];
function session(threadId, name, cwd) {
  return {id:threadId,name,cwd,source:"cli",updatedAt:1742000000,historyMode:"paginated",
    canAcceptDirectInput:true,status:{type:"idle"},modelProvider:"openai"};
}
function preview(threadId, directory, n, trust="trusted", mode="fork") {
  return {operationId:"00000000-0000-4000-8001-"+String(n).padStart(12,"0"),threadId,
    sourceCwd:original,destinationCwd:directory,mode,trust,trustRoot:directory===destination?trustRoot:directory,
    permissions:{profile:trust==="trusted"?"Workspace write":"Read only",profileId:trust==="trusted"?":workspace":":read-only",
      approvalPolicy:trust==="untrusted"?"untrusted":"on-request",approvalsReviewer:"user",workspaceRoots:[directory],networkAccess:trust==="trusted"}};
}
async function run(browser,engine,width,font,out,readinessOnly=false) {
  const phone=width<500;
  const ctx=await browser.newContext({viewport:{width,height:780},isMobile:phone,hasTouch:phone,locale:"en-US",reducedMotion:"reduce"});
  const page=await ctx.newPage();page.setDefaultTimeout(7500);
  const calls=[], writes=[], waiting=[], errors=[];
  let peer, sequence=90, created=false, replacementCwd=destination, owner="a";
  const threads=[session(source,"Gallery inventory",original),session(elsewhere,"Field notes",destination),session(id(613),"Other inventory",otherDirectory)];
  page.on("pageerror",error=>errors.push(error.message));
  await fixture(threads.map(t=>t.id),request=>{
    const {method:m,params,id:requestId}=request;peer=request.peer;
    if(!m){writes.push("server response");return true;}
    const respond=result=>request.peer.send(JSON.stringify({id:requestId,result}));
    const reject=(message,code=-32000,data)=>request.peer.send(JSON.stringify({id:requestId,error:{code,message,data}}));
    if(m.startsWith(method)){
      calls.push({method:m,params});waiting.push({method:m,params,respond,reject});return true;
    }
    if(["turn/start","turn/steer","thread/start","thread/fork","thread/queue/add"].includes(m)){
      writes.push(m);return true;
    }
    if(m==="initialize")respond({userAgent:"codex/0.175.0"});
    else if(m==="web/catalogViews/owner")respond({owner:owner.repeat(64),accountPrincipal:true});
    else if(m==="web/preferences/get")respond({palette:"github",colorScheme:"light",desktopFontSizes:font?{other:font}:{},mobileFontSizes:font?{other:font}:{}});
    else if(m==="thread/list")respond({data:params.sectionId||params.sourceKinds?.length?[]:threads,nextCursor:null});
    else if(m==="thread/read"||m==="thread/resume"){
      const t=threads.find(t=>t.id===params.threadId)??(created&&params.threadId===next?session(next,"Continued inventory",replacementCwd):null);
      respond({thread:t,initialTurnsPage:{data:t?.id===source||t?.id===next?history:[],nextCursor:null}});
    }
    else return false;
    return true;
  })(page);
  const moduleRequests = [];
  await page.route("**/directory-continuation.js*", route => {
    moduleRequests.push(new URL(route.request().url()).search);
    if (readinessOnly && moduleRequests.length === 1) return route.abort();
    return route.fallback();
  });
  const activate=loc=>phone?loc.tap():loc.press("Enter");
  const modal=page.getByRole("dialog",{name:"Continue in another directory",exact:true});
  const field=modal.getByRole("textbox",{name:"Destination directory"});
  const review=modal.getByRole("button",{name:"Review directory",exact:true});
  const create=modal.getByRole("button",{name:"Create session",exact:true});
  const trust=modal.getByRole("button",{name:"Trust directory",exact:true});
  const cancel=modal.getByRole("button",{name:"Cancel",exact:true});
  const panel=modal.locator(".directory-review"),shots=[];
  const confirmed=()=>calls.filter(x=>x.method===method+"confirm");
  const tick=()=>page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
  async function take(part){
    await expect.poll(()=>waiting.some(q=>q.method===method+part)).toBe(true);
    return waiting.splice(waiting.findIndex(q=>q.method===method+part),1)[0];
  }
  async function action(){
    await activate(page.getByRole("button",{name:"Session actions",exact:true}));
    await activate(page.locator('[data-action="change-directory"]'));
  }
  async function entry(){
    await action();
    await expect(modal).toBeVisible();await expect(field).toBeFocused();
  }
  async function prepare(directory, level="trusted", mode="fork"){
    await field.fill(directory);await activate(review);const req=await take("preview");
    assert.deepEqual(req.params,{threadId:source,directory});const info=preview(source,directory,++sequence,level,mode);
    req.respond(info);await expect(panel).toBeVisible();return info;
  }
  async function reopenSource(){
    await page.goto("about:blank");
    await page.goto(origin+"/?thread="+source+"#token=fixture");
    await page.getByRole("heading",{name:"Gallery inventory",exact:true}).waitFor();
  }
  async function screen(tag){
    if(!out)return;const file=engine+"-"+width+"-"+(font||"default")+"-"+tag+".png";
    await page.screenshot({path:path.join(out,file),animations:"disabled"});shots.push(file);
  }
  async function layout(){
    return modal.evaluate(dialog=>{
      const panel=dialog.querySelector(".directory-review"),body=dialog.querySelector("#dialog-body");
      const buttons=[...dialog.querySelectorAll("#dialog-actions button")].filter(n=>n.checkVisibility());
      return {pageOverflow:document.documentElement.scrollWidth-document.documentElement.clientWidth,
        overflow:body.scrollWidth-body.clientWidth,font:getComputedStyle(body).fontSize,focus:document.activeElement===panel.querySelector("h3"),
        buttons:buttons.map(n=>{const r=n.getBoundingClientRect();return {name:n.textContent,width:r.width,height:r.height,
          hit:n.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};})};
    });
  }
  async function checkReadiness() {
    const loading = (request) =>
      request.reject("Integrations are starting.", -32000, {
        reason: "integrationsStarting",
      });
    const status = modal.locator(".directory-feedback");
    const previews = () =>
      calls.filter((c) => c.method === method + "preview").length;
    const priorConfirms = confirmed().length;
    await entry();
    await field.fill(destination);
    await activate(review);
    loading(await take("preview"));
    await expect(status).toHaveText("Waiting for session integrations…");
    await field.fill(otherDirectory);
    const editedCount = previews();
    await page.waitForTimeout(600);
    assert.equal(previews(), editedCount);
    await expect(panel).toBeHidden();
    await expect(review).toBeEnabled();
    await activate(review);
    const editedPreview = await take("preview");
    assert.equal(editedPreview.params.directory, otherDirectory);
    editedPreview.reject("This directory is unavailable.", -32000);
    await expect(status).toHaveText("This directory is unavailable.");
    const errorCount = previews();
    await page.waitForTimeout(600);
    assert.equal(previews(), errorCount);
    await activate(review);
    loading(await take("preview"));
    await expect(status).toHaveText("Waiting for session integrations…");
    await activate(cancel);
    const closedCount = previews();
    await page.waitForTimeout(600);
    assert.equal(previews(), closedCount);
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
    await entry();
    await field.fill(destination);
    await activate(review);
    const initial = await take("preview");
    loading(initial);
    await expect(status).toHaveText("Waiting for session integrations…");
    await expect(review).toBeDisabled();
    await expect(field).toBeEditable();
    const secondPreview = await take("preview");
    assert.deepEqual(secondPreview.params, initial.params);
    loading(secondPreview);
    const thirdPreview = await take("preview");
    assert.deepEqual(thirdPreview.params, initial.params);
    thirdPreview.respond(preview(source, destination, ++sequence, "trusted"));
    await expect(panel).toBeVisible();
    assert.equal(confirmed().length, priorConfirms);
    await activate(create);
    loading(await take("confirm"));
    await expect(
      modal.getByRole("button", { name: "Check request again" }),
    ).toBeEnabled();
    await page.waitForTimeout(600);
    assert.equal(confirmed().length, priorConfirms + 1);
    await activate(cancel);

    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
  }
  try {
    await page.goto(origin+"/?thread="+source+"#token=fixture");
    await page.getByRole("heading",{name:"Gallery inventory",exact:true}).waitFor();
    await expect(page.locator("#message")).toBeEnabled();
    assert.deepEqual(moduleRequests, []);
    if (readinessOnly) {
      await action();
      await expect(modal).toContainText("Could not load these controls.");
      await activate(modal.getByRole("button", { name: "Retry", exact: true }));
      await expect(field).toBeFocused();
      await activate(cancel);
      await checkReadiness();
      assert.deepEqual(moduleRequests, ["", "?retry=1"]);
      return;
    }
    await entry();await expect(review).toBeDisabled();
    await expect(modal.getByLabel("Full paths")).toBeChecked();
    await expect(modal.getByRole("button",{name:destination,exact:true})).toBeVisible();
    await screen("choose");
    await activate(modal.getByRole("button",{name:destination,exact:true}));
    await expect(field).toHaveValue(destination);assert.equal(calls.length,0);
    await activate(review);
    const outdated=await take("preview");
    await field.fill(otherDirectory);assert.equal(await create.count(),0);
    await activate(review);const now=await take("preview");
    now.respond(preview(source,otherDirectory,++sequence,"untrusted"));await expect(panel).toBeVisible();
    outdated.respond(preview(source,destination,++sequence,"trusted"));await tick();
    await expect(panel).toContainText("Untrusted");await expect(panel).toContainText(otherDirectory);
    await expect(panel).toContainText("Network access");await expect(panel).toContainText("Restricted");
    assert(!(await panel.textContent()).includes(destination));assert.equal(confirmed().length,0);
    await expect(panel.getByRole("heading",{name:"Review destination"})).toBeFocused();await expect(trust).toHaveCount(0);
    await activate(cancel);await expect(modal).not.toBeVisible();
    await entry();await field.fill("/gallery/missing");await activate(review);
    (await take("preview")).reject("This directory is unavailable.");
    await expect(modal.getByRole("status")).toHaveText("This directory is unavailable.");
    await expect(create).toHaveCount(0);await expect(field).toBeEditable();
    const unrecorded=await prepare(destination,"unrecorded");
    await expect(panel).toContainText(trustRoot);
    await expect(trust).toBeVisible();await expect(create).toHaveCount(0);
    assert.equal(confirmed().length,0);
    const trustLayout=await layout();assert.equal(trustLayout.overflow,0);assert(trustLayout.focus);
    await screen("trust");
    await activate(trust);const trustRequest=await take("confirm");
    assert.deepEqual(trustRequest.params,{threadId:source,operationId:unrecorded.operationId,trustDirectory:true});
    const trusted=preview(source,destination,++sequence,"trusted");
    trustRequest.respond({state:"review",preview:trusted});await expect(create).toBeVisible();
    await expect(panel).toContainText("Workspace write");await expect(panel).toContainText("On request");await expect(panel).toContainText("You");
    await expect(panel).toContainText("Network access");await expect(panel).toContainText("Enabled");
    await expect(panel).toHaveText(/saved conversation/);
    assert.equal(new URL(page.url()).searchParams.get("thread"),source);assert.equal(confirmed().length,1);
    const confirmLayout=await layout();assert.equal(confirmLayout.overflow,0);assert.equal(confirmLayout.pageOverflow,0);
    assert(confirmLayout.buttons.every(x=>x.hit&&(!phone||x.width>=44&&x.height>=44)));
    await screen("review");
    await activate(create);const first=await take("confirm");
    assert.deepEqual(first.params,{threadId:source,operationId:trusted.operationId,trustDirectory:false});
    await page.keyboard.press("Enter");await tick();assert.equal(confirmed().length,2);
    first.reject("The confirmation was interrupted. Check the request again.");
    const retry=modal.getByRole("button",{name:"Check request again"});await expect(retry).toBeEnabled();
    await activate(retry);const second=await take("confirm");assert.deepEqual(second.params,first.params);
    await activate(cancel);await expect(modal).not.toBeVisible();
    second.respond({state:"completed",replacement:{threadId:next,sourceThreadId:source,cwd:destination,mode:"fork"}});
    await tick();assert.equal(new URL(page.url()).searchParams.get("thread"),source);
    const completed={state:"completed",threadId:source,sourceCwd:original,destinationCwd:destination,mode:"fork",
      replacement:{threadId:next,sourceThreadId:source,cwd:destination,mode:"fork"}};
    const recovered=page.getByRole("dialog",{name:"Directory request",exact:true});
    await action();const uncertain=await take("status");
    assert.deepEqual(uncertain.params,{threadId:source,operationId:trusted.operationId});
    uncertain.respond({state:"pending"});
    await expect(recovered.getByText(/still processing/i)).toBeVisible();
    await expect(recovered.getByRole("button",{name:"Dismiss request"})).toHaveCount(0);
    assert.equal(confirmed().length,3);
    await activate(recovered.getByRole("button",{name:"Check again"}));
    const unknown=await take("status");unknown.respond({state:"unknown"});
    await expect(recovered.getByText(/could not verify the outcome/i)).toBeVisible();
    await expect(recovered.getByRole("button",{name:"Dismiss request"})).toBeVisible();
    await expect(recovered.getByRole("button",{name:"Open new session"})).toHaveCount(0);
    const beforeRecovery=calls.filter(x=>x.method===method+"preview").length;
    for (const changed of [{cwd:"/former-account/different-directory"},{mode:"start"}]){
      await activate(recovered.getByRole("button",{name:"Check again"}));
      const mismatch=await take("status");
      mismatch.respond({...completed,replacement:{...completed.replacement,...changed}});
      await expect(recovered.getByText(/could not verify the outcome/i)).toBeVisible();
      assert(!(await recovered.textContent()).includes("former-account"));
      await expect(recovered.getByRole("button",{name:"Open new session"})).toHaveCount(0);
    }
    assert.equal(calls.filter(x=>x.method===method+"preview").length,beforeRecovery);
    assert.equal(confirmed().length,3);
    await activate(recovered.getByRole("button",{name:"Check again"}));
    const late=await take("status");
    assert.deepEqual(late.params,uncertain.params);
    late.respond(completed);
    await expect(recovered.getByText(destination,{exact:true})).toBeVisible();
    await activate(recovered.getByRole("button",{name:"Stay here",exact:true}));
    await expect(recovered).not.toBeVisible();
    assert.equal(new URL(page.url()).searchParams.get("thread"),source);
    await entry();const fresh=await prepare(otherDirectory,"trusted","start");
    await expect(panel).toContainText("no saved conversation");
    await activate(cancel);assert.equal(confirmed().length,3);
    await entry();await field.fill(destination);await activate(review);const old=await take("preview");
    owner="b";peer.send(JSON.stringify({method:"account/updated",params:{}}));await expect(modal).not.toBeVisible();
    old.respond({...fresh,destinationCwd:"/former-owner-private"});await tick();assert(!(await page.locator("body").textContent()).includes("/former-owner-private"));
    await reopenSource();
    await entry();await field.fill(destination);await activate(review);
    const replaced = await take("preview");
    await reopenSource();await expect(modal).not.toBeVisible();
    replaced.respond(preview(source,"/previous-visit",++sequence));
    await tick();
    assert(!(await page.locator("body").textContent()).includes("/previous-visit"));
    const composer=page.locator("#message");
    await composer.fill("/cd "+otherDirectory);
    if (phone) await page.locator("#send").tap();
    else await composer.press("Control+Enter");
    await expect(modal).toBeVisible();
    await expect(field).toHaveValue(otherDirectory);
    assert.equal(confirmed().length,3);
    await activate(cancel);
    await entry();
    const expired = await prepare(destination, "trusted");
    await activate(create);
    const stale = await take("confirm");
    assert.equal(stale.params.operationId, expired.operationId);
    stale.reject("The destination changed. Review the directory again.", -32602);
    await expect(field).toBeEditable();
    await expect(review).toBeVisible();
    await expect(create).not.toBeVisible();
    const last=await prepare(destination,"trusted");
    assert.notEqual(last.operationId, expired.operationId);
    await activate(create);
    const accepted=await take("confirm");
    assert.deepEqual(accepted.params,{threadId:source,operationId:last.operationId,trustDirectory:false});
    created=true;
    replacementCwd="/gallery/different-directory";
    accepted.respond(completed);
    await expect(modal).not.toBeVisible();
    await expect(page.locator("#notice")).toContainText("The new session did not confirm the reviewed working directory.");
    assert.equal(new URL(page.url()).searchParams.get("thread"),source);
    replacementCwd=destination;
    await action();const resume=await take("status");resume.respond(completed);
    await activate(recovered.getByRole("button",{name:"Open new session",exact:true}));
    await expect.poll(()=>new URL(page.url()).searchParams.get("thread")).toBe(next);
    await expect(page.getByRole("heading",{name:"Continued inventory",exact:true})).toBeVisible();
    assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
    return {width,font,engine,shots,trustLayout,confirmLayout,declinedStalePreview:true,unsolicitedWrites:writes,firstConfirm:unrecorded.trust,reusedOperation:first.params.operationId===second.params.operationId,createdThread:next};
  }finally{await ctx.close();}
}
(async()=>{
  const engine=process.argv.includes("--webkit")?"webkit":"chromium",out=process.env.DIRECTORY_DIALOG_CAPTURE;
  if(out)fs.mkdirSync(out,{recursive:true});
  const b=await({chromium,webkit})[engine].launch();
  try {
    const rows=[];
    for(const [w,f] of [[1360,0],[320,0],[320,24]]){
      rows.push(await run(b,engine,w,f,out));
      if(out)fs.writeFileSync(path.join(out,engine+".json"),JSON.stringify(rows,null,2)+"\n");
    }
    for (const width of [1360, 320]) await run(b, engine, width, 0, null, true);
  }finally{await b.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
