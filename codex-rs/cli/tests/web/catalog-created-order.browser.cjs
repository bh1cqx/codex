const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 840 },
    hasTouch: phone, isMobile: phone, locale: "en-US", timezoneId: "UTC",
  });
  const rows = Array.from({length: 49}, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    name: "Notebook " + (i + 1), cwd: i % 2 ? "/studio" : "/garden",
    historyMode: "paginated", status: {type: "idle"},
    createdAt: i === 0 ? null : 1735689600 + i * 60,
    recencyAt: 1767225600 - i * 60,
    updatedAt: 1704067200, canAcceptDirectInput: true,
  }));
  rows[5].createdAt = rows[6].createdAt;
  rows[25].createdAt = rows[26].createdAt;
  const pins = [rows[11], rows[8]];
  const old = [...rows].sort((a,b) => b.recencyAt - a.recencyAt);
  const created = [...rows].sort((a,b) => (b.createdAt ?? -Infinity) - (a.createdAt ?? -Infinity) || b.id.localeCompare(a.id));
  const oldest = [...rows].sort((a,b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity) || a.id.localeCompare(b.id));
  const catalog = page.locator("#session-list .session-row");
  const group = page.getByLabel("Group sessions", {exact:true});
  const heading = page.locator("#session-time-heading");
  const more = page.getByRole("button", {name:"Load more sessions",exact:true});
  const ids = () => catalog.evaluateAll(nodes => nodes.map(n => n.dataset.threadId));
  const pageIds = (sorted, count) => [...pins, ...sorted.slice(0,count).filter(r => !pins.includes(r))].map(r=>r.id);
  const requests = [], writes = [];
  const saved = {name:"Studio notebooks", filter:"all", color:"", directory:"/studio", draftsWithAttachments:false};
  const owner = "a".repeat(64);
  const activate = node => phone ? node.tap() : node.click();
  let hold, stale;
  try {
    await fixture([], ({peer,id,method,params}) => {
      const reply = result => peer.send(JSON.stringify({id,result}));
      if (method==="initialize") reply({userAgent:"codex/0.175.0"});
      else if (method==="web/catalogViews/owner") reply({owner});
      else if (method==="web/catalogViews/list") reply({owner,views:[saved],supportsNoColor:true,supportsRename:true});
      else if (method==="thread/list") {
        const pinned = !!params.sectionId;
        const include = params.includedThreadIds;
        const direction = params.sortDirection ?? "desc";
        if (pinned) assert.equal(direction,"asc");
        const sorted = pinned ? pins : params.sortKey==="created_at" ? (direction==="asc" ? oldest : created) : old;
        const matches = params.archived || (!pinned && params.sourceKinds?.length) ? [] : sorted.filter(r =>
          (!params.cwd || r.cwd===params.cwd) && (!include || include.includes(r.id)) && (!params.searchTerm || r.name.includes(params.searchTerm)));
        const cursor = params.cursor ? JSON.parse(params.cursor) : null;
        if (cursor) {
          assert.equal(cursor.sort,params.sortKey,"A cursor belongs to its requested sort");
          assert.equal(cursor.direction,direction,"A cursor belongs to its requested direction");
        }
        const start = cursor?.offset ?? 0;
        const end = start + params.limit;
        const result = {data:matches.slice(start,end),nextCursor:end<matches.length ? JSON.stringify({sort:params.sortKey,direction,offset:end}) : null};
        if (!pinned && !include) requests.push({sort:params.sortKey,direction,limit:params.limit,cwd:params.cwd??null,cursor,returned:result.data.map(r=>r.id)});
        if (!pinned && !include && !params.sourceKinds?.length && hold===params.sortKey+"/"+direction && !stale) {
          stale = () => reply(result);hold = null;
        } else reply(result);
      } else if (method==="thread/turns/list" || method==="thread/items/list") reply({data:[],nextCursor:null});
      else {
        if (method==="thread/resume" || method.endsWith("readState/update") || method==="thread/section/move") writes.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin+"/#token=sample");
    await expect(more).toBeVisible();
    await expect.poll(ids).toEqual(pageIds(old,25));
    await expect(group).toHaveValue("recent");
    await expect(heading).toHaveText("Last active");
    hold="created_at/desc";
    await group.selectOption("created");
    await expect.poll(()=>!!stale).toBe(true);
    const cached=new Set(pageIds(old,25));
    await expect.poll(ids).toEqual(pageIds(created,49).filter(id=>cached.has(id)));
    assert.equal(await page.locator("#session-entry-"+created[0].id).count(),0);
    stale();stale=null;
    await expect.poll(ids).toEqual(pageIds(created,25));
    await expect(heading).toHaveText("Created");
    await expect(page.locator(".session-entry .row-time").last()).toHaveAttribute("aria-label",/^Created /);
    const newTime = page.locator("#session-entry-"+created[0].id+" .row-time");
    await expect(newTime).toHaveAttribute("datetime",new Date(created[0].createdAt*1000).toISOString());
    assert(requests.some(r=>r.sort==="created_at" && r.limit===25 && !r.cursor));
    await activate(more);
    await expect.poll(ids).toEqual(pageIds(created,49));
    const absent=page.locator("#session-entry-"+rows[0].id+" .row-time");
    assert.equal(await absent.getAttribute("datetime"), null);
    assert.equal(await absent.getAttribute("aria-label"), null);
    await expect(more).toBeHidden();

    // An outstanding old-order reply cannot replace the newer selection.
    hold="recency_at/desc";
    await group.selectOption("recent");
    await expect.poll(()=>!!stale).toBe(true);
    await group.selectOption("created");
    await expect.poll(ids).toEqual(pageIds(created,25));
    stale();
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    assert.deepEqual(await ids(),pageIds(created,25));
    await expect(group.locator('option[value="oldest"]')).toHaveText("Oldest created");
    await group.selectOption("oldest");
    await expect.poll(ids).toEqual(pageIds(oldest,25));
    await expect(heading).toHaveText("Created");
    assert(requests.some(r=>r.sort==="created_at" && r.direction==="asc" && r.limit===25 && !r.cursor));

    // The two creation orders share a sort key but have different page boundaries.
    hold="created_at/asc";
    stale=null;
    await activate(more);
    await expect.poll(()=>!!stale).toBe(true);
    await group.selectOption("created");
    await expect.poll(ids).toEqual(pageIds(created,25));
    stale();
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    assert.deepEqual(await ids(),pageIds(created,25));

    await group.selectOption("oldest");
    await expect.poll(ids).toEqual(pageIds(oldest,25));
    await activate(more);
    await expect.poll(ids).toEqual(pageIds(oldest,49));
    assert.equal(await absent.getAttribute("datetime"),null);
    assert.equal((await ids()).at(-1),rows[0].id);
    await expect(more).toBeHidden();
    await activate(page.locator("#saved-views"));
    const choice=page.getByRole("button",{name:saved.name,exact:true});
    await activate(choice);
    await expect(group).toHaveValue("oldest");
    await expect.poll(ids).toEqual(pageIds(oldest,49).filter(id=>rows.find(r=>r.id===id).cwd==="/studio"));
    assert(requests.some(r=>r.cwd==="/studio" && r.sort==="created_at" && r.direction==="asc"));
    await group.selectOption("created");
    await expect.poll(ids).toEqual(pageIds(created,49).filter(id=>rows.find(r=>r.id===id).cwd==="/studio"));
    assert(requests.some(r=>r.cwd==="/studio" && r.sort==="created_at" && r.direction==="desc"));
    await group.selectOption("recent");
    await expect(heading).toHaveText("Last active");
    await expect.poll(ids).toEqual(pageIds(old,49).filter(id=>rows.find(r=>r.id===id).cwd==="/studio"));
    await expect(page.locator(".row-time[datetime]").first()).toHaveAttribute("title",/^Last active /);
    assert.deepEqual(writes,[]);
  } finally { await page.close(); }
}

async function exactCreationSeconds(browser, phone, precise) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 840 }, hasTouch: phone, isMobile: phone,
  });
  const fields = [
    ["001", "cli", 850], ["002", "cli", 150],
    ["003", "exec", 450], ["004", "exec", 150],
  ];
  const time = 1735689600;
  const rows = fields.map(([id,source,ms]) => ({
    id: "70000000-0000-4000-8000-000000000" + id, source,
    name: "Tied notebook " + id, cwd: "/studio", createdAt: time, updatedAt: time,
    historyMode: "paginated", status: {type:"idle"}, ms: time * 1000 + ms,
  }));
  const nativeOrder = [...rows].sort((a,b) => a.ms - b.ms || a.id.localeCompare(b.id));
  try {
    await fixture([], ({peer,id,method,params})=>{
      if (method!=="thread/list") return false;
      const named = params.sourceKinds?.length > 0;
      const all = nativeOrder.filter(r => named ? r.source==="exec" : r.source==="cli");
      const ordered = params.sortDirection==="asc" ? all : all.toReversed();
      const data = params.sectionId ? [] : ordered.map(({ms,...row})=>row);
      const result = {data,nextCursor:null};
      if (precise && params.sortKey==="created_at" && data.length)
        result.creationTimesMs = Object.fromEntries(ordered.map(r=>[r.id,r.ms]));
      peer.send(JSON.stringify({id,result}));
      return true;
    })(page);
    await page.goto(origin+"/#token=sample");
    const group=page.getByLabel("Group sessions",{exact:true});
    const displayed=()=>page.locator("#session-list .session-row").evaluateAll(nodes=>nodes.map(n=>n.dataset.threadId));
    for(const [choice,direction] of [["oldest",1],["created",-1]]){
      await group.selectOption(choice);
      const expected=direction===1?nativeOrder:nativeOrder.toReversed();
      if(precise)await expect.poll(displayed).toEqual(expected.map(r=>r.id));
      else for(const source of ["cli","exec"]){
        const ids=expected.filter(r=>r.source===source).map(r=>r.id);
        await expect.poll(async()=>(await displayed()).filter(id=>ids.includes(id))).toEqual(ids);
      }
    }
  } finally {await page.close();}
}

(async()=>{
  const browser=await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for(const phone of [false,true]){
      await check(browser,phone);
      await exactCreationSeconds(browser,phone,true);
      await exactCreationSeconds(browser,phone,false);
    }
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
