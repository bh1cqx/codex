const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = number => "00000000-0000-4000-8000-" + String(number).padStart(12,"0");
const definitions = [
  [1,"Project review"], [2,"Research",1,"/root/research"], [3,"Details",2,"/root/research/details"],
  [4,"Recheck",1,"/root/recheck"], [5,"Other project"], [6,"Notes",5,"/root/notes"],
];
async function check(browser,width,touch) {
  const page = await browser.newPage({viewport:{width,height:780},hasTouch:touch,isMobile:touch});
  const list = page.locator("#session-list"), entry = n => list.locator("#session-entry-"+id(n));
  const toggle = n => list.locator('button[aria-controls="session-agent-children-' + id(n) + '"]');
  const label = n => toggle(n).locator(".agent-branch-bell");
  const branchTerminal = n => toggle(n).locator("xpath=..").locator(":scope > .agent-bell-action > button");
  const shortcut = n => entry(n).locator(":scope > .session-face > .row-terminal");
  const panel = page.locator("#workspace-terminal"), globalBell = page.locator("#terminal-bell-status");
  const shells = [], writes = [], errors = [];
  const archived = new Set();
  const hit = item => touch ? item.tap() : item.click();
  let socket, foreign = false;
  const rows = definitions.map(([n,name,parent,agentPath]) => ({
    id:id(n), name, cwd:n === 4 ? "/other-workspace" : "/project", status:{type:"idle"}, ephemeral:false, historyMode:"legacy",
    canAcceptDirectInput:!parent, updatedAt:100-n, source:parent ? {subAgent:{thread_spawn:{parent_thread_id:id(parent),agent_path:agentPath}}} : "cli",
    ...(parent && {parentThreadId:id(parent),threadSource:"subagent"}),
  }));
  async function openShell(n) {
    const before = shells.length;
    await hit(entry(n).locator(":scope > .session-face > .row-more"));
    await hit(page.getByRole("menuitem",{name:"New terminal here",exact:true}));
    await expect(panel).toBeVisible(); await expect(panel.locator("#terminal-directory")).toHaveText(rows.find(row => row.id === id(n)).cwd);
    await expect.poll(() => shells.length).toBe(before + 1);
    assert.equal(shells.at(-1).owner,id(n)); await hit(panel.locator("#terminal-hide"));
  }
  function ring(index) {
    shells[index].peer.send(JSON.stringify({method:"web/terminal/output",params:{data:Buffer.from("Ready\x07\r\n").toString("base64")}}));
  }
  try {
    page.on("pageerror", error => errors.push(error.message));
    await fixture([], ({id:request,method,peer,params}) => {
      const reply = result => peer.send(JSON.stringify({id:request,result}));
      if (method === "initialize") { socket ??= peer; reply({userAgent:"codex/0.177.4"}); }
      else if (method === "thread/list") {
        const kinds = params.sourceKinds || [];
        reply({data:rows.filter(row => !archived.has(row.id) && (!foreign || row.id === id(5)) && !params.archived && !params.sectionId && !params.attachedToThreadId &&
          (!params.cwd || row.cwd === params.cwd) && (!params.includedThreadIds || params.includedThreadIds.includes(row.id)) &&
          (!params.parentThreadId || row.parentThreadId === params.parentThreadId) &&
          (row.parentThreadId ? kinds.includes("subAgentThreadSpawn") || kinds.includes("subAgent") : !kinds.length || kinds.includes("cli"))),nextCursor:null});
      } else if (method === "web/terminal/open") {
        shells.push({owner:params.threadId,peer}); reply({shell:"sh",cwd:rows.find(row => row.id === params.threadId).cwd});
      }
      else if (method === "web/terminal/resize" || method === "web/terminal/write") reply({});
      else {
        if (["thread/start","thread/fork","thread/resume","turn/start","turn/steer"].includes(method)) writes.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin+"/#token=test");
    await expect(toggle(1)).toHaveAttribute("aria-expanded","false"); await expect(label(1)).toBeHidden();
    await hit(toggle(1)); await hit(toggle(2));
    await openShell(3); await openShell(3); await openShell(4);
    await hit(toggle(1)); await expect(entry(3)).toHaveCount(0);
    ring(0); ring(1); await expect(label(1)).toHaveText("1 agent with a terminal bell");
    await expect(globalBell).toHaveText("2 terminals have unread bells");
    ring(2); await expect(label(1)).toHaveText("2 agents with terminal bells");
    await expect(toggle(1)).toHaveAccessibleName(/2 agents with terminal bells/);
    await expect(toggle(1)).toHaveAttribute("aria-expanded","false"); await expect(entry(3)).toHaveCount(0);
    await expect(label(5)).toBeHidden();
    if (!touch) {
      await hit(toggle(1));
      await entry(3).locator(":scope > .session-face > .session-row").press("ArrowLeft");
      await expect(toggle(2)).toBeFocused();
      await hit(toggle(1));
    }
    await hit(entry(1).locator(":scope > .session-face > .row-more")); await hit(page.getByRole("menuitem",{name:"Filter to this directory"}));
    await expect(toggle(1)).toHaveAttribute("aria-expanded","false"); await expect(label(1)).toHaveText("1 agent with a terminal bell");
    await hit(page.locator("#clear-directory")); await expect(label(1)).toHaveText("2 agents with terminal bells");
    const query = page.locator("#query");
    await query.fill("Project review"); await expect(toggle(1)).toHaveAttribute("aria-expanded","false");
    await expect(label(1)).toHaveText("2 agents with terminal bells");
    await query.fill("/root/recheck"); await expect(label(1)).toHaveText("1 agent with a terminal bell");
    await expect(shortcut(4)).toHaveAttribute("data-bell",""); await expect(entry(3)).toHaveCount(0);
    await query.fill(""); await expect(toggle(1)).toHaveAttribute("aria-expanded","false");
    await hit(toggle(1)); await expect(label(2)).toHaveText("1 agent with a terminal bell");
    await hit(shortcut(3)); await expect(globalBell).toHaveText("2 terminals have unread bells");
    await hit(panel.locator("#terminal-hide")); await expect(label(2)).toHaveText("1 agent with a terminal bell");
    await hit(shortcut(3)); await expect(globalBell).toHaveText("1 terminal has an unread bell");
    await hit(panel.locator("#terminal-hide")); await expect(label(2)).toBeHidden(); await expect(label(1)).toHaveText("1 agent with a terminal bell");
    await hit(shortcut(4)); await expect(globalBell).toBeEmpty(); await hit(panel.locator("#terminal-hide")); await expect(label(1)).toBeHidden();
    await hit(toggle(1)); await openShell(1); ring(3); await expect(shortcut(1)).toHaveAttribute("data-bell","");
    await expect(label(1)).toBeHidden();
    await expect(branchTerminal(1)).toHaveCount(0);
    await hit(shortcut(1)); await expect(globalBell).toBeEmpty(); await hit(panel.locator("#terminal-hide"));
    await hit(toggle(5)); await openShell(6); await hit(toggle(5));
    ring(4); await expect(label(5)).toBeVisible();
    shells[4].peer.send(JSON.stringify({method:"web/terminal/exit",params:{exitCode:0}}));
    await expect(panel.locator('#terminal-tabs option[value="5"]')).toContainText("(closed) · Bell");
    ring(2); await expect(globalBell).toHaveText("2 terminals have unread bells");
    ring(0); await expect(globalBell).toHaveText("3 terminals have unread bells");
    ring(1); await expect(globalBell).toHaveText("4 terminals have unread bells");
    const next = branchTerminal(1), hide = panel.locator("#terminal-hide"), tabs = panel.locator("#terminal-tabs");
    await expect(next).toHaveAccessibleName("Open ringing terminal for /root/recheck in Project review");
    if (touch) { const box=await next.boundingBox(); assert(box.width>=44 && box.height>=44); }
    if (touch) await hit(next); else await next.press("Enter");
    await expect(tabs).toHaveValue("3"); await expect(globalBell).toHaveText("3 terminals have unread bells");
    await hit(hide); await expect(toggle(1)).toHaveAttribute("aria-expanded","false");
    if (!touch) await expect(toggle(1)).toBeFocused();
    await expect(next).toHaveAccessibleName("Open ringing terminal for /root/research/details in Project review");
    await hit(next); await expect(tabs).toHaveValue("1"); await hit(hide);
    await hit(next); await expect(tabs).toHaveValue("2"); await hit(hide);
    await expect(next).toHaveCount(0); await expect(entry(3)).toHaveCount(0); await expect(label(5)).toBeVisible();
    assert.equal(shells.length,5);

    async function setFilter(value) {
      const button=page.locator('#filters button[data-filter="'+value+'"]');
      if (await button.isVisible()) await hit(button); else await page.locator("#more-filters").selectOption(value);
    }
    await setFilter("ringing");
    if (await toggle(5).getAttribute("aria-expanded")==="true") await hit(toggle(5));
    await hit(branchTerminal(5)); await expect(tabs).toHaveValue("5"); await expect(globalBell).toBeEmpty();
    await expect(tabs.locator("option:checked")).toContainText("(closed)"); assert.equal(shells.length,5);
    await hit(hide); await expect(toggle(5)).toHaveCount(0);
    if (!touch) await expect.poll(() => page.evaluate(() => document.activeElement?.closest("#filters")?.id)).toBe("filters");
    await setFilter("all");

    // A press on an agent that leaves the list must not open the next agent's shell.
    ring(2); await expect(next).toHaveAccessibleName(/for \/root\/recheck/); ring(0);
    if (touch) await next.dispatchEvent("pointerdown",{isPrimary:true,button:0});
    else { await next.focus(); await page.keyboard.down("Enter"); }
    archived.add(id(4)); socket.send(JSON.stringify({method:"thread/archived",params:{threadId:id(4)}}));
    await expect(next).toHaveAccessibleName(/for \/root\/research\/details/);
    if (touch) await next.dispatchEvent("click",{detail:1}); else await page.keyboard.up("Enter");
    await expect(panel).toBeHidden(); await expect(next).toBeVisible();
    foreign=true; socket.send(JSON.stringify({method:"account/updated",params:{}}));
    await expect(entry(1)).toHaveCount(0); await expect(entry(5)).toBeVisible(); await expect(list.locator(".agent-branch-bell:visible")).toHaveCount(0);
    assert.deepEqual(writes,[]); assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}

(async () => {
  const browser=await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const [width,touch] of [[1200,false],[320,true]]) await check(browser,width,touch); }
  finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
