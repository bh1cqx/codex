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
  const pins = [rows[11], rows[8]];
  const old = [...rows].sort((a,b) => b.recencyAt - a.recencyAt);
  const created = [...rows].sort((a,b) => (b.createdAt ?? -Infinity) - (a.createdAt ?? -Infinity) || b.id.localeCompare(a.id));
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
        const sorted = pinned ? pins : params.sortKey==="created_at" ? created : old;
        const matches = params.archived || (!pinned && params.sourceKinds?.length) ? [] : sorted.filter(r =>
          (!params.cwd || r.cwd===params.cwd) && (!include || include.includes(r.id)) && (!params.searchTerm || r.name.includes(params.searchTerm)));
        const cursor = params.cursor ? JSON.parse(params.cursor) : null;
        if (cursor) assert.equal(cursor.sort,params.sortKey,"A cursor belongs to its requested order");
        const start = cursor?.offset ?? 0;
        const end = start + params.limit;
        const result = {data:matches.slice(start,end),nextCursor:end<matches.length ? JSON.stringify({sort:params.sortKey,offset:end}) : null};
        if (!pinned && !include) requests.push({sort:params.sortKey,limit:params.limit,cwd:params.cwd??null,cursor,returned:result.data.map(r=>r.id)});
        if (!pinned && !include && !params.sourceKinds?.length && hold===params.sortKey && !stale) {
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
    hold="created_at";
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
    hold="recency_at";
    await group.selectOption("recent");
    await expect.poll(()=>!!stale).toBe(true);
    await group.selectOption("created");
    await expect.poll(ids).toEqual(pageIds(created,25));
    stale();
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    assert.deepEqual(await ids(),pageIds(created,25));
    await activate(page.locator("#saved-views"));
    const choice=page.getByRole("button",{name:saved.name,exact:true});
    await activate(choice);
    await expect(group).toHaveValue("created");
    await expect.poll(ids).toEqual(pageIds(created,49).filter(id=>rows.find(r=>r.id===id).cwd==="/studio"));
    assert(requests.some(r=>r.cwd==="/studio" && r.sort==="created_at"));
    await group.selectOption("recent");
    await expect(heading).toHaveText("Last active");
    await expect.poll(ids).toEqual(pageIds(old,49).filter(id=>rows.find(r=>r.id===id).cwd==="/studio"));
    await expect(page.locator(".row-time[datetime]").first()).toHaveAttribute("title",/^Last active /);
    assert.deepEqual(writes,[]);
  } finally { await page.close(); }
}

(async()=>{
  const browser=await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {await check(browser,false);await check(browser,true);} finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
