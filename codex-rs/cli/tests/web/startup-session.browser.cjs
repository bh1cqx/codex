const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const preview = "Saved <b>preview</b>";

async function verify(browser, mode) {
  const page = await browser.newPage();
  let release, opening, savedPeer, freshPeer, finishResume, adopted;
  const held = new Promise(resolve => { release = resolve; });
  const resumes = [];
  const combined = (mode.startsWith("combined") || mode === "pushed");
  const turnLink = mode === "turn" || mode === "combined turn";
  const result = threadId => ({
    thread:{id:threadId, name:"Saved session", cwd:"/project", status:{type:"idle"}, historyMode:"paginated", canAcceptDirectInput:true},
    initialTurnsPage:{data:[{id:"t", status:"inProgress", items:[{id:"a", type:"agentMessage", text:threadId === id ? "First reply" : "Second session"}]}], nextCursor:null},
  });
  const denied = ["logout", "archive", "new token", "pagehide", "disconnect", "overflow"].includes(mode);
  try {
    if (mode === "handoff snapshot") await page.addInitScript(() => {
      const parse = JSON.parse;
      window.snapshotParses = 0;
      JSON.parse = function (text, ...args) {
        if (typeof text === "string" && text.startsWith('{"id":"web-boot-resume","result":')) window.snapshotParses++;
        return parse.call(this, text, ...args);
      };
    });
    if (mode.startsWith("handoff")) await page.addInitScript(() => {
      const frame = requestAnimationFrame;
      window.requestAnimationFrame = callback => frame.call(window, time => {
        if (callback.name === "render" && !window.renderingAllowed) {
          window.resumeRendering = () => {
            window.renderingAllowed = true;
            frame.call(window, time => { callback(time); window.renderedAfterRelease = true; });
          };
        } else callback(time);
      });
    });
    if (mode === "back") await page.addInitScript(id => {
      history.replaceState(null, "", "/#token=fixture");
      history.pushState(null, "", "/?thread=" + id + location.hash);
    }, id);
    if (mode === "hidden") await page.addInitScript(() => {
      Object.defineProperty(document, "hidden", { configurable:true, value:true });
    });
    if (mode === "no navigation") await page.addInitScript(() => {
      Object.defineProperty(window, "navigation", { value:undefined });
    });
    await fixture([id, other], ({ id: requestId, method, params, peer }) => {
      const reply = result => peer.send(JSON.stringify({ id:requestId, result }));
      if (method === "initialize") {
        savedPeer ??= peer;
        if (savedPeer !== peer) freshPeer = peer;
        if (mode === "pushed") {
          assert.deepEqual(params.webInitialOpening, { threadId: id, preview: true });
          reply({userAgent:"ccx/0.181.0", webSavedOpening:true, webBootResume:true, webSavedOpeningResume:true, webInitialOpening:id});
          opening = threadId => {
            peer.send(JSON.stringify({id:"web-boot-opening",result:{threadId,message:preview}}));
            peer.send(JSON.stringify({id:"web-boot-resume",result:result(threadId)}));
            peer.send(JSON.stringify({method:"item/agentMessage/delta",params:{threadId,turnId:"t",itemId:"a",delta:" and more"}}));
          };
        } else reply({userAgent:"ccx/0.181.0", webSavedOpening:mode !== "old gateway", webBootResume:mode !== "legacy", webSavedOpeningResume:combined});
      } else if (method === "web/session/opening") {
        assert.notEqual(mode, "pushed");
        if (mode === "route" && params.threadId === other) reply({threadId:other, message:""});
        else if (mode === "handoff logout" && params.preview === false) peer.send(JSON.stringify({id:requestId,error:{code:-32000,message:"Session unavailable"}}));
        else if (freshPeer && denied) peer.send(JSON.stringify({id:requestId,error:{code:-32000,message:"Session unavailable"}}));
        else if (freshPeer) reply({threadId:id, message:null});
        else {
          assert.equal(params.preview, !turnLink);
          assert.equal(params.resumeId, combined ? "web-boot-resume" : undefined);
          opening = threadId => {
            if (mode === "combined denied") {
              peer.send(JSON.stringify({id:requestId,error:{code:-32000,message:"Session unavailable"}}));
              return;
            }
            reply({threadId, message:mode === "empty" || turnLink ? null : preview});
            if (combined) {
              peer.send(JSON.stringify({id:params.resumeId, result:result(threadId)}));
              peer.send(JSON.stringify({method:"item/agentMessage/delta",params:{threadId,turnId:"t",itemId:"a",delta:" and more"}}));
            }
          };
        }
      } else if (method === "thread/resume") {
        resumes.push(params);
        const finish = () => {
          const snapshot = result(params.threadId);
          if (mode === "handoff snapshot") snapshot.initialTurnsPage.data[0].items.unshift({
            id:"log", type:"commandExecution", command:"build", status:"completed", aggregatedOutput:"Build output\n".repeat(100_000),
          });
          reply(snapshot);
          peer.send(JSON.stringify({method:"item/agentMessage/delta",params:{threadId:params.threadId,turnId:"t",itemId:"a",delta:" and more"}}));
        };
        if (mode.startsWith("handoff") && mode !== "handoff") finishResume = finish;
        else finish();
      } else {
        if (method === "web/preferences/get") adopted = true;
        return false;
      }
      return true;
    })(page);
    await page.route("**/app.js", async route => {
      await held;
      if (mode === "module failure") await route.abort();
      else await route.fallback();
    });
    const extra = turnLink ? "&focusTurn=t" : (mode === "session window" || mode === "combined session window") ? "&view=session" : "";
    await page.goto(origin + "/?thread=" + id + extra + "#token=fixture", {waitUntil:"commit"});
    const excerpt = page.locator("#opening-message");
    if (mode === "old gateway") {
      await expect.poll(() => Boolean(savedPeer)).toBe(true);
      await page.locator("#opening-message").waitFor({state:"attached"});
      await expect(excerpt).toBeHidden();
      assert.equal(resumes.length,0);
      release();
      await expect(page.locator("#messages")).toContainText("First reply and more");
      assert.equal(opening,undefined);
      assert.equal(resumes.length,1);
      return;
    }
    await expect.poll(() => Boolean(opening)).toBe(true);
    await expect(excerpt).toBeHidden();
    assert.equal(resumes.length, 0);
    if (combined) {
      await expect(page.locator("#conversation-empty")).toHaveText("Opening conversation…");
      await expect(page.locator("#message")).toBeDisabled();
      opening(id);
      if (mode === "combined denied") {
        release();
        await expect(page.getByText(/Session unavailable/i).first()).toBeVisible();
        await expect(page.locator("#messages")).not.toContainText("First reply");
      } else {
        if (turnLink) await expect(excerpt).toBeHidden();
        else await expect(excerpt).toHaveText(preview);
        release();
        await expect(page.locator("#messages")).toContainText("First reply and more");
        await expect(page.locator("#message")).toBeEnabled();
      }
      assert.equal(resumes.length, 0);
      return;
    }
    opening(mode === "wrong member" ? other : id);
    if (mode !== "wrong member" && mode !== "legacy") {
      await expect.poll(() => resumes.length).toBe(1);
      assert.deepEqual(resumes[0], {threadId:id, excludeTurns:true,
        initialTurnsPage:{limit:1, itemsView:"full", sortDirection:"desc", webToolOutput:true, webSavedImages:true}});
    }
    if (["wrong member", "empty", "turn", "no navigation", "hidden"].includes(mode))
      await expect(excerpt).toBeHidden();
    if (mode === "hidden") await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    if (!["wrong member", "empty", "turn", "no navigation"].includes(mode)) {
      await expect(excerpt).toBeVisible();
      await expect(excerpt).toHaveText(preview);
      await expect(excerpt.locator("b")).toHaveCount(0);
      await expect(page.locator("#message")).toBeDisabled();
    }
    if (mode === "legacy" || mode === "wrong member") assert.equal(resumes.length, 0);
    if (mode === "route") await page.evaluate(next => history.pushState({}, "", "?thread=" + next + location.hash), other);
    if (mode === "new token") await page.evaluate(() => history.replaceState(null, "", location.search + "#token=different"));
    if (mode === "back") await page.evaluate(() => history.back());
    if (mode === "logout") savedPeer.send(JSON.stringify({method:"account/updated",params:{reason:"logout"}}));
    if (mode === "archive") savedPeer.send(JSON.stringify({method:"thread/archived",params:{threadId:id}}));
    if (mode === "pagehide") await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", {persisted:true})));
    if (mode === "disconnect") savedPeer.close();
    if (mode === "overflow") {
      for (let i=0; i<65; i++) savedPeer.send(JSON.stringify({method:"server/ping"}));
    }
    if (mode === "route" || mode === "back" || denied) {
      await expect(excerpt).toBeHidden();
      await expect(excerpt).toHaveText("");
    }
    release();
    if (mode.startsWith("handoff")) {
      if (mode === "handoff") {
        await expect(page.locator("#messages")).toContainText("First reply");
        await expect(page.locator("#message")).toBeEditable();
        await expect(excerpt).toBeHidden();
        return;
      }
      await page.waitForFunction(() => typeof window.resumeRendering === "function");
      await expect(excerpt).toBeVisible();
      await expect(excerpt).toHaveText(preview);
      if (mode === "handoff snapshot") {
        await expect.poll(() => adopted).toBe(true);
        finishResume();
        await page.waitForFunction(() => window.snapshotParses > 0);
        assert.equal(await page.evaluate(() => window.snapshotParses), 1, "The adopted socket parses the resume once");
        await page.evaluate(() => window.resumeRendering());
        await expect(page.locator("#messages")).toContainText("First reply and more");
        await expect(excerpt).toBeHidden();
        assert.equal(resumes.length, 1);
        assert.equal(freshPeer, undefined);
        return;
      }
      if (mode === "handoff hidden") await page.evaluate(() => {
        Object.defineProperty(document, "hidden", {configurable:true, value:true});
        document.dispatchEvent(new Event("visibilitychange"));
      });
      if (mode === "handoff route") await page.evaluate(next => history.pushState({}, "", "?thread="+next), other);
      if (mode === "handoff logout") savedPeer.send(JSON.stringify({method:"account/updated",params:{reason:"logout"}}));
      if (["handoff hidden","handoff logout","handoff route"].includes(mode)) {
        await expect(excerpt).toBeHidden();
        await expect(excerpt).toHaveText("");
      }
      await page.evaluate(() => window.resumeRendering());
      if (["handoff hidden", "handoff route", "handoff logout"].includes(mode))
        await page.waitForFunction(() => window.renderedAfterRelease);
      if (mode === "handoff writer") {
        await expect(page.locator('#connection[data-state="connected"]')).toBeVisible();
        await expect(excerpt).toBeVisible();
        await expect(excerpt).toHaveText(preview);
        await page.locator("#message").fill("Draft while opening");
        await expect(page.locator("#send")).toBeDisabled();
        finishResume();
      }
      if (mode === "handoff writer") {
        await expect(page.locator("#messages")).toContainText("First reply and more");
        await expect(page.locator("#message")).toBeEnabled();
      }
      await expect(excerpt).toBeHidden();
    } else if (mode === "module failure") {
      await expect(page.locator("#boot-error[open]")).toBeVisible();
      await expect(excerpt).toHaveText("");
    } else if (mode === "back") {
      await expect(page.locator('#connection[data-state="connected"]')).toBeVisible();
      await expect(page.locator("#conversation")).toBeHidden();
      assert.equal(resumes.length,1);
    } else if (mode === "wrong member" || denied) {
      if (denied) await expect.poll(() => Boolean(freshPeer)).toBe(true);
      await expect(page.getByText(/unavailable for the current account|Session unavailable/i).first()).toBeVisible();
      await expect(page.locator("#messages")).not.toContainText("First reply");
      assert.equal(resumes.length, denied ? 1 : 0);
    } else if (mode === "route") {
      await expect(page.locator("#messages")).toContainText("Second session and more");
      await expect(page.locator("#messages")).not.toContainText("First reply");
      assert.deepEqual(resumes.map(req => req.threadId), [id,other]);
    } else {
      await expect(page.locator("#messages")).toContainText("First reply and more");
      await expect(excerpt).toBeHidden();
      await expect(page.locator("#message")).toBeEnabled();
      assert.equal(resumes.length,1);
    }
  } finally { release(); await page.close(); }
}

async function largeOpening(browser, afterSnapshot) {
  const page = await browser.newPage();
  const gate = Promise.withResolvers(), peers = [], reads = [];
  const text = "Large synthetic command output. ".repeat(40_000);
  const snapshot = {
    thread: {id, name:"Long session", cwd:"/project", status:{type:"active",activeFlags:[]}, historyMode:"paginated", canAcceptDirectInput:true},
    initialTurnsPage: {data:[{id:"live", status:"inProgress", items:[
      {id:"build", type:"commandExecution", command:"build", cwd:"/project", status:"completed", aggregatedOutput:text},
      {id:"answer", type:"agentMessage", text:"Snapshot"},
    ]}], nextCursor:null},
  };
  try {
    await fixture([id], ({id:rid, method, peer}) => {
      if (method === "initialize") {
        peers.push(peer);
        peer.send(JSON.stringify({id:rid,result:{webSavedOpening:true, webBootResume:true,
          webSavedOpeningResume:true, webInitialOpening:id}}));
        if (afterSnapshot !== "unconfirmed" || peers.length > 1)
          peer.send(JSON.stringify({id:"web-boot-opening", result:{threadId:id,message:preview}}));
        if (peers.length === 1 || afterSnapshot === "delta") {
          const reply = JSON.stringify({id:"web-boot-resume",result:snapshot});
          peer.send(reply);
          if (afterSnapshot === "duplicate") peer.send(reply);
          if (afterSnapshot === "overflow") peer.send(JSON.stringify({method:"server/progress",params:{text}}));
          if (afterSnapshot === "logout") peer.send(JSON.stringify({method:"account/updated",params:{reason:"logout"}}));
          peer.send(JSON.stringify({method:"item/agentMessage/delta",params:{threadId:id,turnId:"live",itemId:"answer",delta:" and live update"}}));
        } else peer.send(JSON.stringify({id:"web-boot-resume",error:{code:-32000,message:"Session unavailable"}}));
        return true;
      }
      if (["thread/resume","thread/turns/list"].includes(method)) reads.push(method);
      return false;
    })(page);
    await page.addInitScript(() => {
      const parse = JSON.parse;
      window.resumeParses = 0;
      window.resumeReceived = false;
      window.WebSocket = class extends WebSocket {
        constructor(...args) {
          super(...args);
          this.addEventListener("message", ({data}) => {
            if (typeof data === "string" && data.startsWith('{"id":"web-boot-resume","result":')) window.resumeReceived = true;
          });
        }
      };
      JSON.parse = function(value, ...args) {
        if (typeof value === "string" && value.startsWith('{"id":"web-boot-resume","result":')) window.resumeParses++;
        return parse.call(this, value, ...args);
      };
    });
    await page.route("**/app.js", async route=>{await gate.promise; await route.fallback();});
    await page.goto(origin + "/?view=session&thread=" + id + "#token=fixture",{waitUntil:"commit"});
    await page.waitForFunction(()=>window.resumeReceived);
    assert.equal(peers.length,1);
    if (afterSnapshot === "delta") await expect(page.locator("#opening-message")).toHaveText(preview);
    else await expect(page.locator("#opening-message")).toBeHidden();
    assert.equal(await page.evaluate(()=>window.resumeParses),0);
    gate.resolve();
    if (afterSnapshot === "delta") {
      await expect(page.locator('[data-item-id="answer"]')).toHaveText(/Snapshot and live update/);
      assert.equal(peers.length,1);
      assert.deepEqual(reads,[]);
      assert.equal(await page.evaluate(()=>window.resumeParses),1);
    } else {
      await expect.poll(()=>peers.length).toBe(2);
      await expect(page.locator("#messages")).not.toContainText("Snapshot");
    }
  } finally { gate.resolve(); await page.close(); }
}

async function linkedOpening(browser, mode, historyMode = "paginated") {
  const mixed = mode === "mixed";
  const page = await browser.newPage();
  const target = "turn 04/notes?tag=one&next#read+λ";
  const build = "a".repeat(40);
  let releaseModule, ready, locates = 0, targetReads = 0, recentPages = 0;
  const module = new Promise(resolve => { releaseModule = resolve; });
  try {
    await page.addInitScript(() => {
      const parse = JSON.parse;
      window.oversizedParses = 0;
      JSON.parse = function(data, ...args) {
        if (typeof data === "string" && data.length > 1024 * 1024) window.oversizedParses++;
        return parse.call(this, data, ...args);
      };
    });
    await fixture([id], ({id:requestId, method, params, peer}) => {
      const send = result => peer.send(JSON.stringify({id:requestId, result}));
      if (method === "initialize") {
        send({userAgent:"ccx/0.181.0", buildCommit:build, webServerBuildCommit:mixed ? "b".repeat(40) : build,
          webSavedOpening:true, webSavedOpeningResume:true, webBootResume:true, webTurnLocation:true, webInitialOpening:id});
        peer.send(JSON.stringify({id:"web-boot-opening", result:{threadId:id, message:null}}));
        peer.send(JSON.stringify({id:"web-boot-resume", result:{
          thread:{id, name:"Saved session", cwd:"/project", status:{type:"idle"}, historyMode, canAcceptDirectInput:true},
          initialTurnsPage:{data:[{id:"newest",status:"completed",items:[]}],nextCursor:"previous"},
        }}));
        ready = true;
      } else if (method === "thread/turns/locate") {
        assert.deepEqual(params,{threadId:id,turnId:target});locates++;
        if (mode === "repeated") peer.send(JSON.stringify({id:requestId,error:{code:-32600,message:"This turn ID belongs to multiple attempts. Choose another turn."}}));
        else send({turnCursor:"target"});
      } else if (method === "thread/turns/list") {
        if (params.cursor === "previous" && params.itemsView === "full") recentPages++;
        const first = params.cursor === "target" && ++targetReads === 1;
        if (mode === "failed page" && first) {
          peer.send(JSON.stringify({id:requestId,error:{code:-32000,message:"Try again"}}));
          return true;
        }
        const stale = first && mode === "updated";
        const data = params.cursor === "target" ? [{id:target,status:"completed",items:[
          {id:"message",type:"agentMessage",text:stale ? "Obsolete answer" : "Earlier linked answer"},
        ]}] : [];
        send({data,nextCursor:null,backwardsCursor:mode === "wrong cursor" ? "another attempt" : params.cursor,
          ...(mode === "oversized" && first ? {metadata:"x".repeat(1024*1024)} : {})});
        if (stale) peer.send(JSON.stringify({method:"item/completed",params:{threadId:id,turnId:target,
          item:{id:"message",type:"agentMessage",text:"Earlier linked answer"}}}));
      } else return false;
      return true;
    })(page);
    await page.route("**/app.js", async route => { await module; await route.fallback(); });
    await page.goto(origin + "/?thread=" + id + "&focusTurn=" + encodeURIComponent(target) + "#token=fixture", {waitUntil:"commit"});
    await expect.poll(()=>ready).toBe(true);
    if (!mixed) {
      await expect.poll(()=>locates).toBe(1);
      if (mode !== "repeated") await expect.poll(()=>targetReads).toBe(1);
    } else {
      assert.equal(locates,0);
      assert.equal(targetReads,0);
    }
    await expect(page.getByText("Earlier linked answer",{exact:true})).toHaveCount(0);
    releaseModule();
    if (mode === "repeated" || mode === "wrong cursor") {
      await expect(page.getByText(mode === "repeated" ? /multiple attempts/ : /turn is no longer available/).first()).toBeVisible();
      await expect(page.locator('[data-turn-start="'+target+'"]')).toHaveCount(0);
      assert.equal(targetReads, mode === "repeated" ? 0 : 1);
      return;
    }
    const anchor = page.locator(".history-turn-anchor[data-linked-turn]");
    await expect(anchor).toBeFocused();
    const focused = await anchor.getAttribute("data-turn-start");
    assert(focused === target || (historyMode === "legacy" && mode === "updated" &&
      focused === "\u001f" + JSON.stringify([target, "target"])));
    await expect(page.getByText("Earlier linked answer",{exact:true}).first()).toBeVisible();
    await expect(page.locator("#message")).toBeEditable();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => setTimeout(done, 0))));
    assert.equal(recentPages, mixed ? 1 : 0, "An indexed link to an earlier turn skips the automatic recent page");
    assert.equal(locates,1);
    assert.equal(targetReads, ["failed page", "oversized", "updated"].includes(mode) ? 2 : 1);
    if (mode === "oversized") assert.equal(await page.evaluate(() => window.oversizedParses), 0);
  } finally { releaseModule(); await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const afterSnapshot of ["delta", "duplicate", "overflow", "logout", "unconfirmed"]) await largeOpening(browser, afterSnapshot);
    for (const mode of ["early", "mixed", "failed page", "oversized", "updated"])
      await linkedOpening(browser, mode);
    for (const mode of ["early", "updated", "repeated", "wrong cursor"])
      try { await linkedOpening(browser, mode, "legacy"); } catch (error) { throw new Error("legacy " + mode, {cause:error}); }
    for (const mode of ["valid", "session window", "combined", "pushed", "combined turn", "combined session window", "combined denied", "legacy", "old gateway", "wrong member", "empty", "turn", "hidden", "handoff", "handoff logout", "handoff hidden", "handoff route", "handoff writer", "handoff snapshot",
      "no navigation", "logout", "archive", "new token", "route", "back", "pagehide", "disconnect", "overflow", "module failure"]) {
      try { await verify(browser, mode); } catch (error) { throw new Error(mode, {cause:error}); }
    }
  }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
