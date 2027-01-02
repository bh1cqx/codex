const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const [parent, working, idle, saved, foreign, older] = [1, 2, 3, 4, 5, 6].map(n => "00000000-0000-4000-8000-00000000000" + n);
const root = { id: parent, name: "Studio", cwd: "/studio", source: "cli", historyMode: "paginated",
  updatedAt: 20, status: { type: "notLoaded" } };
const now = Math.floor(Date.now() / 1000);
const chats = [
  { id: working, name: "Type samples", active: true, idle: false },
  { id: idle, name: "Page spacing", active: false, idle: true },
  { id: saved, name: "Saved ideas", active: false },
].map(fields => ({ parentId: parent, storage: "attached", updatedAt: now, preview: "", ...fields }));

async function verify(browser, openChild, stage, wrongParent = false) {
  const touch = stage === "early";
  const page = await browser.newPage({viewport:{width:touch ? 390 : 1200,height:800},isMobile:touch,hasTouch:touch});
  let releaseApp, peer;
  const gate = new Promise(resolve => { releaseApp = resolve; });
  const reads = [], opens = [], resumes = [], roster = [];
  let confirmLink;
  try {
    const second = { ...root, id:foreign, name:"Second parent", updatedAt:10 };
    await fixture([parent], request => {
      const { id, method, params } = request;
      peer = request.peer;
      const send = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ webCatalogBoot: true, webSideLinkOpen: true, webSideOpeningReply: Boolean((openChild && openChild !== older) || stage === "early") });
      else if (method === "thread/list" && !params.archived && !params.includedThreadIds && !params.ancestorThreadId)
        send({ data: params.sectionId ? [] : (stage ? [root,second] : [root]), nextCursor: null });
      else if (method === "web/sideConversation/recent") {
        reads.push(params.threadIds);
        send({ chats: [...chats, { ...chats[0], id: foreign, parentId: foreign }], idleChats: [
          { ...chats[1], id: older, name: "Earlier sketches", updatedAt: now - 2 * 86400 },
          { ...chats[1], id: foreign, parentId: foreign },
        ] });
      } else if (method === "web/catalog/linkedSide") {
        opens.push(params);
        const result = { side: { id: params.sideThreadId, attachedToThreadId: parent, parentThread: root,
          message: "Saved child reply with <b>literal text</b>." } };
        if (openChild) confirmLink = (value = result) => send(value);
        else send(result);
      } else if (method === "thread/resume" && stage && params.threadId === working) {
        resumes.push(params.threadId);
        send({thread:{...root,id:working,name:"Type samples",attachedToThreadId:parent,forkedFromId:parent,
          threadSource:"tui_side_chat",status:{type:"idle"},canAcceptDirectInput:true},
          initialTurnsPage:{data:[{id:"side-turn",status:"completed",items:[
            {id:"side-answer",type:"agentMessage",text:"Side chat transcript"},
          ]}],nextCursor:null}});
      } else {
        if (method === "thread/resume") resumes.push(params.threadId);
        if (method === "web/sideConversation/list") roster.push(params);
        return false;
      }
      return true;
    })(page);
    await page.route("**/app.js", async route => { await gate; await route.fallback(); });
    await page.goto(origin + "/#token=fixture", { waitUntil: "commit" });
    const list = page.locator("#session-list");
    const child = id => list.locator('.catalog-side-chat[data-side-id="' + id + '"]');
    const badge = id => child(id).locator(".pill");
    const count = page.locator('#filters [data-filter="working"] .count');
    await expect(list).toHaveAttribute("data-boot-rows", "");
    await expect(child(working)).toHaveAccessibleName("Type samples Active");
    await expect(child(idle).locator("bdi")).toHaveCSS("font-family", /Palatino/);
    await expect(badge(idle)).toHaveText("Idle");
    await expect(badge(idle)).toBeVisible();
    await expect(badge(saved)).toBeHidden();
    await expect(child(foreign)).toHaveCount(0);
    await expect(count).toHaveText("1");
    const initialReads = [[parent, ...(stage ? [second.id] : [])]];
    assert.deepEqual(reads, initialReads);
    if (stage) {
      const preview = page.locator("#catalog-preview"), region = preview.getByRole("region", {name:"Recent side chats"});
      if (stage === "live") {
        releaseApp();
        await expect(list).not.toHaveAttribute("data-boot-rows", "");
      }
      if (touch) await list.locator(".opening-row-preview").first().tap();
      else await list.locator(".session-row").first().press("p");
      await expect(region.getByRole("button", {name:"Type samples Active"})).toBeVisible();
      await expect(region.getByRole("button", {name:"Page spacing Idle"})).toBeVisible();
      await expect(region.getByRole("button", {name:"Saved ideas"})).toBeVisible();
      await expect(region.getByRole("button")).toHaveCount(3);
      await preview.getByRole("button", {name:"Next session"}).click();
      await expect(preview.locator("#catalog-preview-title")).toHaveText(second.name);
      await expect(region).toBeHidden();
      await preview.getByRole("button", {name:"Previous session"}).click();
      const pick = region.locator('[data-side-id="'+working+'"]');
      await pick.focus();
      await pick.evaluate(button=>{window.sideShortcut=button;});
      if (stage !== "early") {
        releaseApp();
        await expect(preview).not.toHaveAttribute("data-opening","");
        await expect(pick).toBeFocused();
        assert(await pick.evaluate(button=>button===window.sideShortcut));
        peer.send(JSON.stringify({method:"thread/status/changed",params:{threadId:working,status:{type:"idle"}}}));
        await expect(pick).toHaveAccessibleName("Type samples Idle");
        assert.deepEqual(reads, initialReads);
      }
      assert.deepEqual(opens, []);
      assert.deepEqual(resumes, []);
      assert.deepEqual(roster, []);
      if (stage === "held page") {
        const box = await pick.boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.keyboard.press("ArrowRight");
        await page.mouse.up();
        await expect(preview.locator("#catalog-preview-title")).toHaveText(second.name);
        await expect(region).toBeHidden();
        await page.evaluate(()=>window.sideShortcut.click());
        assert.deepEqual(opens, []);
        assert.equal(new URL(page.url()).searchParams.has("side"), false);
        return;
      }
      if (stage === "discard") {
        peer.send(JSON.stringify({method:"account/updated",params:{reason:"logout"}}));
        await expect(preview).toBeHidden();
        await page.evaluate(()=>window.sideShortcut.click());
        assert.deepEqual(opens, []);
        return;
      }
      if (stage === "new tab") {
        await page.evaluate(() => { window.open = address => { window.sideWindow = address; return null; }; });
        await pick.press("Control+Enter");
        const url = new URL(await page.evaluate(()=>window.sideWindow));
        assert.equal(url.searchParams.get("side"), working);
        assert.equal(url.searchParams.get("thread"), parent);
        await expect(preview).toBeVisible();
        assert.deepEqual(opens, []);
        return;
      }
      if (touch) await pick.tap();
      else await pick.press("Enter");
      await expect.poll(()=>new URL(page.url()).searchParams.get("side")).toBe(working);
      await expect(preview).toBeHidden();
      assert.equal(new URL(page.url()).searchParams.get("thread"), parent);
      const expected = [{threadId:parent,sideThreadId:working,forOpen:true,...(stage === "early" && {preview:true})}];
      await expect.poll(()=>opens).toEqual(expected);
      if (stage === "early") await expect(page.locator("#opening-message")).toContainText("Saved child reply");
      releaseApp();
      await expect(page.locator("#messages")).toContainText("Side chat transcript");
      assert.deepEqual(opens, expected);
      assert.deepEqual(resumes.filter(id => id === working), [working]);
      return;
    }
    const ready = page.locator('#filters [data-filter="idle"]');
    await expect(ready.locator(".count")).toHaveText("2");
    await expect(child(older)).toHaveCount(0);
    if (openChild) {
      await page.locator(openChild === working ? '#filters [data-filter="working"]' : '#filters [data-filter="idle"]').click();
      await expect(child(openChild === working ? idle : working)).toHaveCount(0);
      await expect(child(saved)).toHaveCount(0);
      await expect(list.locator(".session-row .pill")).toHaveText("Saved");
      await page.locator("#query").fill(openChild === working ? "Type samples" : "Earlier sketches");
      await page.locator("#query").press("Enter");
      await expect.poll(() => opens).toEqual([{ threadId: parent, sideThreadId: openChild, forOpen: true, ...(openChild === working && {preview:true}) }]);
      assert.equal(new URL(page.url()).searchParams.get("side"), openChild);
      const pane = page.locator("#conversation"), title = page.locator("#conversation-title");
      await expect(pane).toBeHidden();
      if (wrongParent) {
        confirmLink({side:{id:openChild,attachedToThreadId:foreign}});
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await expect(pane).toBeHidden();
        return;
      }
      confirmLink();
      await expect(pane).toBeVisible();
      await expect(title).toHaveText(openChild === working ? "Type samples" : "Earlier sketches");
      const excerpt = page.locator("#opening-message");
      if (openChild === working) {
        await expect(excerpt).toHaveText("Saved child reply with <b>literal text</b>.");
        await expect(excerpt.locator("b")).toHaveCount(0);
        await expect(page.locator("#conversation-empty")).toHaveText("Latest saved reply · Opening side conversation…");
      } else {
        await expect(excerpt).toBeHidden();
        await expect(page.locator("#conversation-empty")).toHaveText("Opening side conversation…");
      }
      if (openChild === working)
        peer.send(JSON.stringify({method:"thread/archived",params:{threadId:working}}));
      else
        peer.send(JSON.stringify({method:"account/updated",params:{reason:"logout"}}));
      await expect(pane).toBeHidden();
      await expect(excerpt).toBeHidden();
      await expect(excerpt).toHaveText("");
      await expect(title).not.toContainText(openChild === working ? "Type samples" : "Earlier sketches");
    } else {
      await ready.click();
      await expect(child(working)).toHaveCount(0);
      await expect(child(saved)).toHaveCount(0);
      await expect(child(older)).toBeVisible();
      await child(idle).focus();
      releaseApp();
      await expect(list).not.toHaveAttribute("data-boot-rows", "");
      await expect(child(idle)).toBeFocused();
      await expect(badge(idle)).toHaveAttribute("data-status", "idle");
      await expect(badge(idle)).toBeVisible();
      assert.deepEqual(reads, [[parent]]);
      const status = type => peer.send(JSON.stringify({ method: "thread/status/changed", params: { threadId: idle, status: { type } } }));
      status("notLoaded");
      await expect(child(idle)).toHaveCount(0);
      await expect(ready.locator(".count")).toHaveText("1");
      await expect(child(older)).toBeVisible();
      status("idle");
      await expect(badge(idle)).toBeVisible();
      await expect(ready.locator(".count")).toHaveText("2");
    }
    assert.deepEqual(resumes, []);
  } finally {
    releaseApp();
    await page.close();
  }
}

(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch(engine === chromium ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {});
  try {
    await verify(browser);
    await verify(browser, working);
    await verify(browser, working, undefined, true);
    await verify(browser, older);
    for (const stage of ["early","adopted","live","discard","held page","new tab"]) await verify(browser, undefined, stage);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
