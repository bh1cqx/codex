const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, touch) {
  const page = await browser.newPage({viewport:{width:touch?390:1360,height:780},hasTouch:touch,isMobile:touch});
  const all = Array.from({length:36},(_,i)=>({
    id:"00000000-0000-4000-8000-"+String(i+1).padStart(12,"0"),
    name:(i===0||i===35)?"Shared notes":"Note "+i, cwd:"/project", source:"cli", ephemeral:false,
    status:{type:"idle"},historyMode:"paginated",canAcceptDirectInput:true,createdAt:1700000000-i,updatedAt:1700000000-i,
  }));
  const recent=all[0].id,old=all.at(-1).id,shells=[],lookups=[],effects=[];
  const entry=id=>page.locator("#session-entry-"+id),rows=page.locator("#session-list .session-row");
  const visibleIds=()=>rows.evaluateAll(ns=>ns.map(n=>n.dataset.threadId));
  const control=id=>page.locator('#filters button[data-filter="'+id+'"]'),more=page.locator("#more-filters");
  const panel=page.locator("#workspace-terminal"),tabs=panel.locator("#terminal-tabs");
  const field=n=>panel.locator("#terminal-pane-"+n+" .xterm-helper-textarea");
  const count=control("terminals").locator(".count"),hit=el=>touch?el.tap():el.click();
  const filter=async id=>{
    await expect.poll(async () => await control(id).isVisible() ||
      (await more.isVisible() && await more.locator('option[value="'+id+'"]').evaluate(option => !option.hidden && !option.disabled))).toBe(true);
    if (await control(id).isVisible()) await hit(control(id));
    else await more.selectOption(id);
    await expect(control(id)).toHaveAttribute("aria-pressed","true");
  };
  const fresh=async(id,n)=>{
    await hit(entry(id).locator(".row-more"));
    await hit(page.getByRole("menuitem",{name:"New terminal here",exact:true}));
    await expect(field(n)).toBeFocused();await expect(panel.locator("#terminal-directory")).toHaveText("/project");
    await hit(panel.locator("#terminal-hide"));
  };
  let main;
  try {
    await fixture(all.map(r=>r.id),({peer,id,method,params})=>{
      const reply=result=>peer.send(JSON.stringify({id,result}));
      if (method==="initialize") { main=peer;reply({userAgent:"codex/0.177.4"}); }
      else if (method==="thread/list") {
        let data=all.filter(r=>!r.archived);
        if (params.archived||params.sectionId||params.attachedToThreadId||
          (params.sourceKinds?.length&&!params.sourceKinds.includes("cli"))) data=[];
        if (params.includedThreadIds) {
          lookups.push({ids:params.includedThreadIds,current:params.currentAccountOnly});
          data=data.filter(r=>params.includedThreadIds.includes(r.id));
        }
        if (params.sortDirection==="asc") data.reverse();
        const start=Number(params.cursor||0),end=start+params.limit;
        reply({data:data.slice(start,end),nextCursor:end<data.length?String(end):null});
      } else if (method==="web/terminal/open") {
        shells.push({id:params.threadId,peer,writes:[]});reply({shell:"sh",cwd:"/project"});
      } else if (method==="web/terminal/write") {
        shells.find(sh=>sh.peer===peer).writes.push(Buffer.from(params.data,"base64").toString());reply({});
      } else if (method==="web/terminal/resize") reply({});
      else {
        if (["thread/resume","turn/start","turn/steer","thread/queue/add"].includes(method))effects.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin+"/#token=test");await expect(rows).toHaveCount(25);
    await expect(control("terminals")).toBeHidden();
    await hit(page.locator("#toggle-workspace-terminal"));await expect(field(1)).toBeFocused();
    await hit(panel.locator("#terminal-hide"));await expect(control("terminals")).toBeHidden();
    await fresh(recent,2);await fresh(recent,3);await expect(count).toHaveText("1");
    await page.locator("#grouping").selectOption("oldest");await expect(entry(old)).toBeVisible();
    await fresh(old,4);await page.locator("#grouping").selectOption("recent");
    await expect(entry(old)).toHaveCount(0);await expect(count).toHaveText("1+");
    const before=lookups.length;
    await page.locator("#query").fill("#4");
    await filter("terminals");
    await expect.poll(visibleIds).toEqual([old]);
    await expect(entry(old).locator('[data-terminal-match="show-4"]')).toBeVisible();
    await page.locator("#query").fill("");
    await expect.poll(visibleIds).toEqual([recent,old]);await expect(count).toHaveText("2");
    assert(lookups.slice(before).some(q=>q.current&&q.ids.includes(old)));
    assert.deepEqual(shells.map(sh=>sh.id),[undefined,recent,recent,old]);
    await page.locator("#query").fill("unmatched");await expect(rows).toHaveCount(0);
    await expect(page.locator("#search-all-sessions")).toBeHidden();await expect(page.locator("#catalog-lookup")).toBeHidden();
    await page.locator("#query").fill("");await expect(rows).toHaveCount(2);
    const output = (number, data) => shells[number - 1].peer.send(JSON.stringify({
      method: "web/terminal/output", params: { data: Buffer.from(data).toString("base64") },
    }));
    const bell = (number, line) => output(number, "\r\n" + line + "\x07\r\n");
    const query = page.locator("#query"), ringCount = control("ringing").locator(".count");
    const reader = page.getByRole("dialog", { name: "Terminal output", exact: true });
    const fieldText = reader.getByRole("textbox"), closeReader = reader.getByRole("button", { name: "Close", exact: true });
    const expectMarkedLine = async line => {
      await expect(fieldText).toBeFocused();
      assert.equal(await fieldText.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), line);
    };
    await filter("all");
    bell(1, "Standalone signal");
    await expect(page.locator("#terminal-bell-status")).toHaveText("1 terminal has an unread bell");
    await expect(ringCount).toHaveText("0");
    output(2, "\x1b]2;Early check\x07");
    output(3, "\x1b]2;Spare check\x07");
    output(4, "\x1b]2;Old check\x07");
    bell(2, "Early signal");
    bell(4, "Older signal");
    await expect(page.locator("#terminal-bell-status")).toHaveText("3 terminals have unread bells");
    await filter("ringing");
    await expect.poll(visibleIds).toEqual([recent, old]);
    await expect(ringCount).toHaveText("2");
    await expect(entry(recent).getByRole("group", {name: "Ringing terminals for Shared notes"}).locator(".row-terminal-match")).toHaveCount(1);
    await query.fill("Shared notes");
    await expect(entry(old).locator('[data-terminal-match="show-4"]')).toBeVisible();
    await query.fill("spare check");
    await expect(rows).toHaveCount(0);
    bell(3, "Second signal");
    await expect.poll(visibleIds).toEqual([recent]);
    await query.fill("");
    await expect(entry(recent).locator(".row-terminal-match")).toHaveCount(2);
    await expect(entry(old).locator(".row-terminal-match")).toHaveCount(1);
    const readThird = entry(recent).locator('[data-terminal-match="read-3"]');
    await hit(readThird);
    await expectMarkedLine("Second signal");
    await expect(entry(recent).locator(".row-terminal-match")).toHaveCount(1);
    await expect(entry(recent).locator('[data-terminal-match="read-3"]')).toHaveCount(0);
    await hit(closeReader);
    await query.fill("");
    await expect.poll(visibleIds).toEqual([recent, old]);
    await expect(ringCount).toHaveText("2");

    shells[3].peer.send(JSON.stringify({method:"web/terminal/exit",params:{exitCode:7}}));
    await query.fill("old check");
    await hit(entry(old).locator('[data-terminal-match="read-4"]'));
    await expectMarkedLine("Older signal");
    await expect(reader.locator("#terminal-output-name")).toContainText("closed");
    await hit(closeReader);
    await query.fill("");
    await expect.poll(visibleIds).toEqual([recent]);
    await hit(entry(recent).locator(".row-more"));
    await hit(page.getByRole("menuitem", { name: "Read ringing terminal output", exact: true }));
    await expectMarkedLine("Early signal");
    await expect(rows).toHaveCount(0);
    await hit(closeReader);
    await expect(control("ringing")).toHaveAttribute("aria-pressed", "true");
    await expect(ringCount).toHaveText("0");
    await expect(page.locator("#list-empty")).toHaveText("No session terminals have unread bells in this tab.");
    await expect(page.locator("#terminal-bell-status")).toHaveText("1 terminal has an unread bell");
    await expect(tabs).toHaveValue("4");
    await expect(panel).toBeHidden();
    await filter("terminals");
    await expect(entry(old)).toHaveAttribute("data-terminal-state","closed");await expect(count).toHaveText("2");
    all.at(-1).archived=true;main.send(JSON.stringify({method:"thread/archived",params:{threadId:old}}));
    await expect.poll(visibleIds).toEqual([recent]);await expect(count).toHaveText("1");
    await hit(entry(recent).locator(".row-terminal"));await expect(tabs).toHaveValue("3");
    await hit(panel.locator("#terminal-kill"));await expect(count).toHaveText("1");
    await tabs.selectOption("2");await hit(panel.locator("#terminal-kill"));await expect(rows).toHaveCount(0);
    await expect(control("terminals")).toHaveAttribute("aria-pressed","true");
    await hit(panel.locator("#terminal-hide"));await filter("all");await expect(rows).toHaveCount(25);
    assert(shells.every(sh=>sh.writes.length===0));assert.deepEqual(effects,[]);
  } finally { await page.close(); }
}
(async()=>{
  const browser=await (process.argv.includes("--webkit")?webkit:chromium).launch();
  try { for (const touch of [false,true]) await verify(browser,touch); }
  finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
