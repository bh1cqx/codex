const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
function session(n, name, parent, agentPath, cwd = "/workspace") {
  return { id: id(n), name, cwd, updatedAt: 100 - n, historyMode: "paginated", status: {type:"idle"},
    source: parent ? {subAgent:{thread_spawn:{parent_thread_id:id(parent),agent_path:agentPath}}} : "cli",
    ...(parent && {parentThreadId:id(parent),threadSource:"subagent"}) };
}

async function check(browser, width, touch) {
  const page = await browser.newPage({ viewport: {width, height: 760}, isMobile: touch, hasTouch: touch });
  const title = "Release review", rows = [session(1,title), session(2,"Research",1,"/root/research"),
    session(3,"Audit",1,"/root/audit","/another"), session(4,"Details",2,"/root/research/details"),
    session(5,"Other project"), session(6,"Notes",5,"/root/notes")];
  rows[0].status = rows[1].status = {type:"active",activeFlags:[]};
  rows[1].canAcceptDirectInput = true;
  const errors = [], writes = [];
  let socket, newAccount = false, checkedNewAccount = false;
  const list = page.locator("#session-list"), query = page.locator("#query"), matches = page.locator("#catalog-match-count");
  const row = n => list.locator('.session-row[data-thread-id="' + id(n) + '"]');
  const more = n => list.locator("#session-entry-" + id(n) + " > .session-face > .row-more");
  const toggle = n => list.locator('button[aria-controls="session-agent-children-' + id(n) + '"]');
  const children = n => list.locator("#session-agent-children-" + id(n) + " > li");
  const hit = node => touch ? node.tap() : node.click();
  async function status(value) {
    const button = page.locator('#filters [data-filter="' + value + '"]');
    if (await button.isVisible()) await hit(button); else await page.locator("#more-filters").selectOption(value);
    await query.fill(title);
  }
  async function color(name) {
    await hit(page.locator("#filter-color"));
    await hit(page.getByRole("menuitemradio", {name,exact:true}));
    await query.fill(title);
  }
  function rename(n, name) {
    rows.find(thread => thread.id === id(n)).name = name;
    socket.send(JSON.stringify({method:"thread/name/updated",params:{threadId:id(n),threadName:name}}));
  }
  try {
    page.on("pageerror", e => errors.push(e.message));
    await fixture([], ({id:seq,method,params,peer}) => {
      const send = result => peer.send(JSON.stringify({id:seq,result}));
      if (method === "initialize") { socket = peer; send({userAgent:"codex/0.177.4"}); }
      else if (method === "web/preferences/get") send({palette:"github",colorScheme:"system",sessionColors:{[id(1)]:"blue",[id(3)]:"blue"}});
      else if (method === "thread/list") {
        if (newAccount) checkedNewAccount = true;
        const kinds = params.sourceKinds || [];
        const data = rows.filter(item => !params.archived && !params.sectionId &&
          (!params.cwd || item.cwd === params.cwd) && (!params.includedThreadIds || params.includedThreadIds.includes(item.id)) &&
          (item.parentThreadId ? kinds.some(kind => kind.startsWith("subAgent")) : !kinds.length || kinds.includes("cli")));
        send({data,nextCursor:null});
      } else if (method === "thread/turns/list") send({data:[],nextCursor:null});
      else if (method === "thread/read" || method === "thread/resume") {
        if (method === "thread/resume") writes.push([method,params.threadId]);
        send({thread:rows.find(item => item.id === params.threadId),initialTurnsPage:{data:[],nextCursor:null}});
      } else {
        if (["thread/start","thread/fork","turn/start","turn/steer"].includes(method)) writes.push([method,params.threadId]);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "false");
    await query.fill(title);
    await expect(matches).toHaveAttribute("data-count", "1");
    await expect(list.locator(".session-row")).toHaveCount(1);
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "false");
    await expect(toggle(1)).toHaveAccessibleName(/Browse child agents/);
    if (touch) await hit(toggle(1)); else await row(1).press("ArrowRight");
    await expect(children(1)).toHaveCount(2);
    await expect(toggle(2)).toHaveAttribute("aria-expanded", "false");
    await expect(row(4)).toHaveCount(0);
    await expect(row(5)).toHaveCount(0);
    await expect(matches).toHaveAttribute("data-count", "1");
    if (touch) await hit(toggle(2)); else { await row(1).press("ArrowRight"); await expect(row(2)).toBeFocused(); await row(2).press("ArrowRight"); }
    await expect(row(4)).toBeVisible();
    await hit(more(4));
    await expect(page.getByRole("menuitem", {name:"Open parent session",exact:true})).toBeVisible();
    await page.keyboard.press("Escape");
    await query.fill("/root/audit");
    await expect(row(3)).toBeVisible();
    await expect(row(2)).toHaveCount(0);
    await query.fill(title);
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "false");
    await color("Blue");
    await hit(toggle(1));
    await expect(row(3)).toBeVisible();
    await expect(row(2)).toHaveCount(0);
    await color("All sessions");
    await status("working");
    await hit(toggle(1));
    await expect(row(2)).toBeVisible();
    await expect(row(3)).toHaveCount(0);
    await status("all");
    await hit(more(1));
    await hit(page.getByRole("menuitem", {name:"Filter to this directory",exact:true}));
    await query.fill(title);
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "false");
    await hit(toggle(1));
    await expect(row(2)).toBeVisible();
    await expect(row(3)).toHaveCount(0);
    await expect(children(1)).toHaveCount(1);
    rename(5, title);
    await expect(matches).toHaveAttribute("data-count", "2");
    await expect(toggle(5)).toHaveAttribute("aria-expanded", "false");
    await expect(row(6)).toHaveCount(0);
    await expect(row(2)).toBeVisible();
    rename(5, "Other project");
    rename(1, "Earlier review");
    await expect(list.locator(".session-row")).toHaveCount(0);
    rename(5, title);
    await expect(row(5)).toBeVisible();
    await expect(toggle(5)).toHaveAttribute("aria-expanded", "false");
    await expect(row(2)).toHaveCount(0);
    await query.fill("");
    await expect(toggle(1)).toHaveAttribute("aria-expanded", "false");
    await query.fill(title);
    await hit(toggle(5));
    await expect(row(6)).toBeVisible();
    newAccount = true;
    rows[5].source.subAgent.thread_spawn.agent_path = "/root/updated_notes";
    socket.send(JSON.stringify({method:"account/updated",params:{}}));
    await expect.poll(() => checkedNewAccount).toBe(true);
    await expect(row(6)).toHaveCount(0);
    await query.fill(title);
    await expect(toggle(5)).toHaveAttribute("aria-expanded", "false");
    await hit(toggle(5));
    await expect(row(6).locator(".row-title")).toHaveText("/root/updated_notes");
    assert.deepEqual(writes, []);
    if (touch) await row(6).tap(); else await row(6).press("Enter");
    await expect.poll(() => new URL(page.url()).searchParams.get("thread")).toBe(id(6));
    assert(writes.every(([method,target]) => method === "thread/resume" && target === id(6)));
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const [width,touch] of [[1200,false],[320,true],[390,true]]) await check(browser,width,touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode=1; });
