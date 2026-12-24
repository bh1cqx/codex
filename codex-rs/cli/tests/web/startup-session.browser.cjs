const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";

async function verify(browser, mode) {
  const page = await browser.newPage();
  let release, opening, savedPeer, freshPeer;
  const held = new Promise(resolve => { release = resolve; });
  const resumes = [];
  try {
    await fixture([id, other], ({ id: requestId, method, params, peer }) => {
      const reply = result => peer.send(JSON.stringify({ id:requestId, result }));
      if (method === "initialize") {
        if (savedPeer && savedPeer !== peer) freshPeer = peer;
        reply({userAgent:"ccx/0.181.0", webSavedOpening:true, webBootResume:mode !== "legacy"});
      } else if (method === "web/session/opening") {
        if (mode === "route" && params.threadId === other) reply({threadId:other, message:""});
        else if (freshPeer) peer.send(JSON.stringify({id:requestId,error:{code:-32000,message:"Account changed"}}));
        else { savedPeer = peer; opening = threadId => reply({threadId, message:"Saved preview"}); }
      } else if (method === "thread/resume") {
        resumes.push(params);
        const result = {
          thread:{id:params.threadId, name:"Saved session", cwd:"/project", status:{type:"idle"}, historyMode:"paginated", canAcceptDirectInput:true},
          initialTurnsPage:{data:[{id:"t", status:"inProgress", items:[{id:"a", type:"agentMessage", text:params.threadId === id ? "First reply" : "Second session"}]}], nextCursor:null},
        };
        reply(result);
        peer.send(JSON.stringify({method:"item/agentMessage/delta",params:{threadId:params.threadId,turnId:"t",itemId:"a",delta:" and more"}}));
      } else return false;
      return true;
    })(page);
    await page.route("**/app.js", async route => { await held; await route.fallback(); });
    await page.goto(origin + "/?thread=" + id + "#token=fixture", {waitUntil:"commit"});
    await expect.poll(() => Boolean(opening)).toBe(true);
    assert.equal(resumes.length, 0);
    opening(mode === "wrong member" ? other : id);
    if (["valid","logout","route"].includes(mode)) {
      await expect.poll(() => resumes.length).toBe(1);
      assert.deepEqual(resumes[0], {threadId:id, excludeTurns:true,
        initialTurnsPage:{limit:1, itemsView:"full", sortDirection:"desc", webToolOutput:true, webSavedImages:true}});
      if (mode === "route") await page.evaluate(next => history.pushState({}, "", "?thread=" + next + location.hash), other);
      if (mode === "logout") {
        savedPeer.send(JSON.stringify({method:"account/updated",params:{reason:"logout"}}));
        await page.waitForTimeout(30);
      }
    } else {
      await page.waitForTimeout(100);
      assert.equal(resumes.length,0);
    }
    release();
    if (mode === "wrong member" || mode === "logout") {
      if (mode === "logout") await expect.poll(() => Boolean(freshPeer)).toBe(true);
      await expect(page.getByText(/unavailable for the current account|Account changed/i).first()).toBeVisible();
      await expect(page.locator("#messages")).not.toContainText("First reply");
      assert.equal(resumes.length, mode === "logout" ? 1 : 0);
    } else if (mode === "route") {
      await expect(page.locator("#messages")).toContainText("Second session and more");
      await expect(page.locator("#messages")).not.toContainText("First reply");
      assert.deepEqual(resumes.map(req => req.threadId), [id,other]);
    } else {
      await expect(page.locator("#messages")).toContainText("First reply and more");
      await expect(page.locator("#message")).toBeEnabled();
      assert.equal(resumes.length,1);
    }
  } finally { release(); await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const mode of ["valid","legacy","wrong member","logout","route"]) await verify(browser, mode); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
