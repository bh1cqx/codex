const assert = require("node:assert/strict");
const { chromium, expect, webkit } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000082";

async function check(browser, popout) {
  const context = await browser.newContext({
    viewport: {width: popout ? 360 : 1280, height: 780},
    isMobile: popout, hasTouch: popout,
  });
  const page = await context.newPage();
  const errors = [], forces = [], queued = [], starts = [];
  const thread = {id, cwd:"/notes", name:"Observations", source:"cli", ephemeral:false,
    historyMode:"paginated", canAcceptDirectInput:true, status:{type:"idle"}};
  const named = (suffix, name, extra = {}) => ({...thread, id:id.slice(0,-2) + suffix, name, ...extra});
  const working = named("83", "Current research", {status:{type:"active",activeFlags:[]}});
  const approval = named("84", "Review the change", {status:{type:"active",activeFlags:["waitingOnApproval"]}});
  const child = named("85", "Parser worker", {status:working.status,
    source:{subAgent:{thread_spawn:{parent_thread_id:id,depth:1}}}});
  const side = named("86", "Side investigation");
  const foreign = named("87", "Other session");
  const catalog = [thread, working, approval, child];
  let socket, connections = 0, openingCatalog = false, holdReconnect = false, current = {draining:false, drainId:null, canForce:false};
  if (popout) current = {draining:true, drainId:"first", canForce:true};
  const publish = (recipient = socket) => recipient.send(JSON.stringify({method:"web/daemon/drainState", params:current}));
  try {
    page.on("pageerror", error => errors.push(error.message));
    await fixture([id], ({peer, method, id:request, params}) => {
      const reply = result => peer.send(JSON.stringify({id:request,result}));
      if (method === "initialize") {
        assert.equal(params.webDaemonDrain, true);
        if (!openingCatalog) {
          socket = peer;
          connections++;
        }
        reply({userAgent:"codex/0.181.0", webDaemonDrain:true});
      } else if (method === "thread/read" || method === "thread/resume") {
        const opened = [...catalog,side].find(row => row.id === params.threadId);
        reply({thread:opened, initialTurnsPage:{data:[], nextCursor:null}});
      } else if (method === "thread/list") {
        reply({data: params.sectionId || params.archived ? [] : catalog.filter(row => !params.includedThreadIds || params.includedThreadIds.includes(row.id)), nextCursor:null});
      } else if (method === "web/sideConversation/recent") {
        const chat = {id:side.id,parentId:id,name:side.name,preview:"",storage:"attached",active:true,updatedAt:Math.floor(Date.now()/1000)};
        reply({chats:[chat, {...chat,id:foreign.id,parentId:foreign.id,name:"Other account"},
          {...chat,id:id.slice(0,-2)+"88",name:"Other tab temporary chat",storage:"temporary"}]});
      } else if (method === "thread/queue/add") {
        const queuedSubmission = {...params, id:"queued-" + queued.length};
        queued.push(queuedSubmission);
        reply({queuedSubmission});
      } else if (method === "thread/queue/list") {
        reply({data:queued,nextCursor:null});
      } else if (method === "turn/start") {
        starts.push(params);
        reply({turn:{id:"new"}});
      } else if (method === "web/daemon/forceRestart") {
        forces.push({params, reply, reject:message=>peer.send(JSON.stringify({id:request,error:{code:-32000,message}}))});
      } else return false;
      return true;
    }, origin, (method, _, peer) => {
      if (method !== "initialized" || holdReconnect) return;
      if (openingCatalog) {
        peer.send(JSON.stringify({method:"web/daemon/drainState",params:{
          draining:true,drainId:current.drainId,canForce:true,
        }}));
        setTimeout(() => publish(peer), 75);
      } else publish(peer);
    })(page.context());
    await page.goto(origin + (popout ? "/?view=session&thread=" + id : "/") + "#token=test");
    if (popout) await expect(page.locator("#message")).toBeEnabled();
    else await expect(page.locator(".session-row").first()).toBeVisible();
    const banner = page.locator("#daemon-drain"), status = banner.getByRole("status");
    const button = banner.getByRole("button", {name:"Force restart now"});
    const active = banner.getByRole("button", {name:"View active sessions"});
    const progress = banner.locator("#daemon-drain-progress");
    const decisions = banner.getByRole("button", { name: "Review pending decisions" });
    const hit = target => popout ? target.tap() : target.click();
    async function openFromDrain(control, panel, activate, check) {
      const selectedUrl = page.url();
      await expect(control).toBeVisible();
      await expect(control).toHaveAccessibleDescription("Opens in a new Command Center tab.");
      assert.equal(await control.getAttribute("aria-controls"), null);
      openingCatalog = true;
      const [target] = await Promise.all([page.context().waitForEvent("page"), activate()]);
      try {
        await expect(target.locator(panel)).toBeVisible();
        if (check) await check(target);
        assert.equal(await target.evaluate(() => window.opener), null);
        assert.equal(new URL(target.url()).searchParams.has("thread"), false);
        await expect(page).toHaveURL(selectedUrl);
        await expect(page.locator("#message")).toHaveValue("Unsent in popout");
      } finally {
        openingCatalog = false;
        await target.close();
      }
    }
    if (!popout) {
      await expect(banner).toBeHidden();
      current = {draining:true, drainId:null, canForce:false};
      publish();
      await expect(status).toContainText("draining");
      await expect(progress).toBeHidden();
      await expect(button).toBeHidden();
      current = {draining:true, drainId:"first", canForce:true};
      publish();
    }
    await expect(button).toBeEnabled();
    await expect(status).toContainText("interrupts active work and can lose unsaved progress");
    await expect(progress).toBeHidden();
    current = {...current, runningTurns:2, pendingRequests:1, waitingForUser:1,
      startedAt:Math.floor(Date.now()/1000) - 180};
    publish();
    await expect(progress).toHaveText("2 active turns · 1 awaiting approval or input · 1 pending request · 3 min elapsed");
    const resumed = connections + 1;
    holdReconnect = true;
    socket.close();
    await expect(status).toHaveText("Connection lost during the daemon restart. Reconnecting…");
    const lastKnown = "Last known · 2 active turns · 1 awaiting approval or input · 1 pending request · 3 min elapsed";
    await expect(progress).toHaveText(lastKnown);
    await expect(button).toBeHidden();
    await expect.poll(() => connections).toBe(resumed);
    await page.evaluate(() => {
      const now = Date.now;
      try {
        Date.now = () => now() + 120_000;
        document.dispatchEvent(new Event("visibilitychange"));
      } finally {
        Date.now = now;
      }
    });
    await expect(progress).toHaveText(lastKnown);
    await expect(active).toBeHidden();
    await expect(decisions).toBeHidden();
    holdReconnect = false;
    current = {draining:true, drainId:"first", canForce:true};
    publish();
    await expect(button).toBeEnabled();
    await expect(progress).toBeHidden();
    await expect(status).toContainText("interrupts active work");
    const start = new Date("2027-01-31T12:00:00Z");
    await page.clock.install({time:start});
    current = {...current, runningTurns:2, startedAt:start.getTime() / 1000};
    publish();
    await expect(progress).toHaveText("2 active turns · Less than 1 min elapsed");
    if (popout) {
      await page.locator("#message").fill("Unsent in popout");
      await openFromDrain(active, "#navigator-session-" + working.id, () => active.tap());
      openingCatalog = true;
      const stale = await page.context().newPage();
      try {
        await stale.goto(origin + "/?drainView=sessions&drainId=finished#token=test");
        await expect(stale.locator("#daemon-drain-progress")).toContainText("2 active turns");
        await expect(stale.locator("#navigator")).toBeHidden();
        assert.equal(new URL(stale.url()).searchParams.has("drainView"), false);
      } finally {
        openingCatalog = false;
        await stale.close();
      }
    } else {
      await page.locator("#switch-session").press("Enter");
      const finder = page.locator("#navigator"), filter = finder.locator("#navigator-search");
      const directSide = finder.locator(`#navigator-session-${side.id}`);
      await expect(directSide).toHaveAccessibleName(/Side investigation.*Active side chat · Observations/);
      const badge = directSide.locator('.pill[data-status="working"]');
      await expect(badge).toHaveText("Active side chat");
      const parent = finder.locator(`#navigator-session-${id}`);
      assert(await parent.evaluate(el => el.nextElementSibling?.id.endsWith("86")));
      await filter.fill(side.name);
      await expect(filter).toHaveAttribute("aria-activedescendant", `navigator-session-${side.id}`);
      await expect(directSide.locator("mark")).toHaveText(side.name);
      await expect(finder.locator(`#navigator-session-${foreign.id}`)).toHaveCount(0);
      socket.send(JSON.stringify({method:"thread/status/changed", params:{threadId:side.id,status:{type:"idle"}}}));
      await page.clock.runFor(80);
      await expect(directSide).toHaveAccessibleName(/Side investigation.*Idle side chat · Observations/);
      await expect(directSide.locator('.pill[data-status="idle"]')).toBeVisible();
      socket.send(JSON.stringify({method:"thread/status/changed", params:{threadId:side.id,status:{type:"notLoaded"}}}));
      await page.clock.runFor(80);
      await expect(directSide).toHaveAccessibleName(/Side investigation.*Recent side chat · Observations/);
      await expect(directSide.locator(".pill")).toHaveCount(0);
      await filter.fill(side.id);
      await expect(filter).toHaveAttribute("aria-activedescendant", `navigator-session-${side.id}`);
      await filter.fill(thread.name);
      await expect(directSide).toHaveCount(0);
      await filter.fill("");
      await expect(directSide).toHaveCount(0);
      await filter.press("Escape");
      socket.send(JSON.stringify({method:"thread/status/changed", params:{threadId:side.id,status:{type:"active",activeFlags:[]}}}));
      await page.clock.runFor(80);
      await active.click();
      const dialog = page.getByRole("dialog", {name:"Active sessions in this catalog"});
      await expect(dialog).toBeVisible();
      const options = dialog.locator(".navigator-option");
      await expect(options).toHaveCount(4);
      for (const title of [working.name, approval.name, child.name, side.name])
        await expect(options.filter({hasText:title})).toHaveCount(1);
      await expect(options.filter({hasText:approval.name})).toContainText("Approval");
      await expect(options.filter({hasText:side.name})).toContainText("Active side chat · Observations");
      const running = options.filter({hasText:working.name});
      const turnId = "turn-with-tool";
      const item = {type:"commandExecution",id:"check",command:"cargo test",status:"inProgress"};
      const emit = (method, params) => socket.send(JSON.stringify({method,params:{threadId:working.id,...params}}));
      await running.focus();
      await progress.evaluate(el => {
        el.visibilityChecks = 0;
        el.toggleAttribute = (...args) => {
          el.visibilityChecks++;
          return Element.prototype.toggleAttribute.call(el, ...args);
        };
      });
      emit("turn/started", {turn:{id:turnId,status:"inProgress",items:[]}});
      emit("item/started", {turnId,item});
      await expect(running).toContainText("Running tests");
      await expect(running).toBeFocused();
      emit("item/completed", {turnId,item:{...item,status:"completed",exitCode:0}});
      await expect(running).not.toContainText("Running tests");
      await expect(running).toBeFocused();
      assert.equal(await progress.evaluate(el => {
        delete el.toggleAttribute;
        return el.visibilityChecks;
      }), 0);
      await dialog.locator("#navigator-search").fill(side.name);
      await expect(options).toHaveCount(1);
      socket.send(JSON.stringify({method:"thread/status/changed", params:{threadId:side.id,status:{type:"idle"}}}));
      await expect(options).toHaveCount(0);
      await dialog.locator("#navigator-search").fill(working.name);
      await options.click();
      await expect(page).toHaveURL(new RegExp(working.id));
      await expect(dialog).toBeHidden();
    }
    await page.clock.fastForward(4 * 60_000);
    await expect(progress).toHaveText("2 active turns · 4 min elapsed");
    current = {...current, pauseRequestedTurns:1};
    publish();
    await expect(progress).toContainText("1 asked to pause");
    current = {...current, pauseRequestedTurns:0};
    publish();
    await expect(progress).toContainText("0 asked to pause");
    delete current.pauseRequestedTurns;
    current = {...current, countsChangedAt:current.startedAt + 170};
    publish();
    await expect(progress).toHaveText("2 active turns · 4 min elapsed · Counts unchanged for 1 min");
    await page.clock.fastForward(50_000);
    await expect(progress).toHaveText("2 active turns · 4 min elapsed · Counts unchanged for 2 min");
    await expect(decisions).toBeHidden();
    current = {...current, countsChangedAt:current.startedAt + 290, waitingForUser:1, childAgentTurns:1};
    publish();
    await expect(progress).toHaveText("2 active turns (1 child agent) · 1 awaiting approval or input · 4 min elapsed");
    if (popout) {
      await openFromDrain(decisions, "#decision-inbox", () => decisions.press("Enter"), async tab => {
        await expect(tab.locator("#inbox-owner")).toHaveText(approval.name);
        await expect(tab.locator("#decision-inbox")).toHaveAttribute("data-pane", "detail");
      });
      current = {...current, waitingForUser:2};
      publish();
      await expect(progress).toContainText("2 awaiting approval or input");
      await openFromDrain(decisions, "#decision-inbox", () => decisions.press("Enter"), async tab => {
        await expect(tab.locator(`[data-inbox-thread="${approval.id}"]`)).toBeVisible();
        await expect(tab.locator("#decision-inbox")).toHaveAttribute("data-pane", "list");
      });
    } else {
      await decisions.press("Enter");
      const inbox = page.locator("#decision-inbox");
      await expect(inbox).toBeVisible();
      await expect(inbox.locator(`[data-inbox-thread="${approval.id}"]`)).toBeVisible();
      await expect(decisions).toBeHidden();
      await inbox.locator("#inbox-close").click();
      await page.clock.runFor(64);
      await expect(decisions).toBeFocused();
      assert.deepEqual(forces, []);
    }
    current = {...current, runningTurns:1, waitingForUser:null, childAgentTurns:0};
    publish();
    await expect(progress).toHaveText("1 active turn · 4 min elapsed");
    await expect(decisions).toBeHidden();
    current = {...current, runningTurns:0};
    publish();
    await expect(progress).toHaveText("0 active turns · 4 min elapsed");
    await expect(active).toBeHidden();
    current = {...current, pendingRequests:2};
    publish();
    await expect(progress).toHaveText("0 active turns · 2 pending requests · 4 min elapsed");
    current = {...current, pendingRequests:1};
    publish();
    await expect(progress).toHaveText("0 active turns · 1 pending request · 4 min elapsed");
    current = {...current, runningTurns:null, pendingRequests:-1};
    publish();
    await expect(progress).toHaveText("4 min elapsed");
    assert.equal(await progress.locator("xpath=ancestor::*[@role='status' or @aria-live='polite' or @aria-live='assertive']").count(), 0);
    current = {draining:true, drainId:"first", canForce:true, runningTurns:1};
    publish();
    await expect(progress).toHaveText("1 active turn");
    if (popout) {
      const draft = page.locator("#message");
      await draft.fill("Continue after restart");
      await expect(page.locator("#send-label")).toHaveText("Queue");
      await hit(page.locator("#send"));
      await expect(page.locator("#queued-count")).toHaveText("Queued (1)");
      assert.equal(queued[0].input[0].text, "Continue after restart");
      assert.deepEqual(starts, []);
      await draft.fill("Keep this draft");
      await draft.focus();
      current = {...current, canForce:false, runningTurns:2};
      publish();
      await expect(progress).toHaveText("2 active turns");
      await expect(button).toBeVisible();
      await expect(button).toBeDisabled();
      assert.deepEqual(forces, []);
      await expect(draft).toBeFocused();
      current = {...current, canForce:true};
      publish();
      await expect(button).toBeEnabled();
    }
    if (popout) await hit(button);
    else {
      await button.focus();
      await page.keyboard.down("Enter");
      current = {draining:true, drainId:"second", canForce:true};
      publish();
      await expect(progress).toBeHidden();
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      await page.keyboard.up("Enter");
      assert.equal(forces.length, 0);
      await button.press("Enter");
    }
    await expect(button).toBeDisabled();
    await expect(status).toHaveText("Requesting a force restart…");
    await expect.poll(() => forces.length).toBe(1);
    assert.deepEqual(forces[0].params, {drainId:current.drainId});
    forces[0].reject("Restart was rejected.");
    await expect(status).toHaveText("Restart was rejected.");
    await expect(button).toBeEnabled();
    await hit(button);
    await expect.poll(() => forces.length).toBe(2);
    forces[1].reply({accepted:true});
    await expect(status).toContainText("accepted");
    await expect(button).toBeDisabled();
    current = {draining:false, drainId:null, canForce:false};
    socket.close();
    await expect.poll(() => connections).toBe(resumed + 1);
    await expect(banner).toBeHidden();
    assert.equal(forces.length, 2);
    if (popout) await expect(page.locator("#message")).toHaveValue("Keep this draft");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch();
  try { for (const popout of [false,true]) await check(browser, popout); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
