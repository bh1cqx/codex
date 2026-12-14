const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, touch) {
  const page = await browser.newPage({viewport:{width:touch ? 390 : 1280,height:780},hasTouch:touch,isMobile:touch});
  const panel = page.locator("#workspace-terminal");
  const tabs = panel.locator("#terminal-tabs");
  const split = panel.locator("#terminal-split");
  const pane = n => panel.locator("#terminal-pane-"+n);
  const field = n => pane(n).locator(".xterm-helper-textarea");
  const hit = control => touch ? control.tap() : control.click();
  const shells = [], writes = () => shells.map(shell => shell.input.join(""));
  const calls = [];
  let finishRelaunch;
  function wire(peer, method, params) { peer.send(JSON.stringify({method,params})); }
  async function groups(label, pair, others) {
    const expected = [{label,values:pair}];
    if (others.length) expected.push({label:"Other terminals",values:others});
    await expect.poll(() => tabs.locator("optgroup").evaluateAll(nodes => nodes.map(group => ({
      label:group.label, values:[...group.children].map(option => Number(option.value)),
    })))).toEqual(expected);
    await expect(tabs.locator(":scope > option")).toHaveCount(0);
  }
  async function flat(values) {
    await expect(tabs.locator("optgroup")).toHaveCount(0);
    assert.deepEqual(await tabs.evaluate(s => [...s.options].map(o => Number(o.value))),values);
  }
  try {
    await fixture([], ({peer,id,method,params}) => {
      const reply = result => peer.send(JSON.stringify({id,result}));
      if (method === "web/terminal/open") {
        const n = shells.length+1;
        shells.push({peer,input:[]});
        const opened = () => {
          reply({shell:"sh",cwd:"/workspace"});
          wire(peer,"web/terminal/output",{data:Buffer.from("History for shell "+n+"\r\n").toString("base64")});
        };
        if (n===5) finishRelaunch=opened; else opened();
      } else if (method === "web/terminal/write") {
        shells.find(sh => sh.peer===peer).input.push(Buffer.from(params.data,"base64").toString());
        reply({});
      } else if (method === "web/terminal/resize") reply({});
      else {
        if (["thread/resume","turn/start","turn/steer","thread/queue/add"].includes(method)) calls.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin+"/#token=test");
    await hit(page.locator("#toggle-workspace-terminal"));
    for (let n=1;n<=4;n++) {
      if (n>1) await hit(panel.locator("#terminal-new"));
      await expect(field(n)).toBeFocused();
      await expect(pane(n).locator(".xterm-rows")).toContainText("History for shell "+n);
      await field(n).press(String(n));
    }
    await flat([1,2,3,4]);
    const options = await tabs.locator("option").elementHandles();
    await tabs.selectOption("1"); await hit(split); await groups("Split panes",[1,4],[2,3]);
    await expect(field(4)).toBeFocused();
    await tabs.evaluate(s => {
      window.switcherChanges = 0;
      new MutationObserver(records => { window.switcherChanges += records.length; })
        .observe(s,{childList:true,subtree:true});
    });
    await tabs.focus(); await page.keyboard.down("ArrowUp");
    await expect(field(1)).toBeFocused();
    await page.keyboard.down("ArrowUp"); await page.keyboard.up("ArrowUp");
    await groups("Split panes",[1,4],[2,3]);
    assert.equal(await page.evaluate(()=>window.switcherChanges),0);
    assert.deepEqual(writes(),["1","2","3","4"]);

    await hit(split); await groups("Saved split",[1,4],[2,3]);
    await tabs.selectOption("4"); await expect(field(4)).toBeFocused(); await expect(pane(1)).toBeHidden();
    await hit(split); await groups("Split panes",[1,4],[2,3]);
    await expect(pane(1)).toHaveAttribute("data-pane","first");
    await expect(pane(4)).toHaveAttribute("data-pane","second");
    await tabs.selectOption("2"); await groups("Split panes",[1,2],[3,4]);
    await hit(panel.locator("#terminal-rename"));
    await page.locator("#terminal-name").fill("Test runner"); await page.locator("#terminal-name").press("Enter");
    await expect(tabs.locator('option[value="2"]')).toContainText("Test runner");
    wire(shells[1].peer,"web/terminal/exit",{exitCode:3});
    await expect(tabs.locator('option[value="2"]')).toContainText("(closed)");
    await groups("Split panes",[1,2],[3,4]);
    await hit(panel.locator("#terminal-relaunch")); await groups("Split panes",[1,5],[2,3,4]);
    await expect.poll(()=>typeof finishRelaunch).toBe("function");
    await expect(field(5)).toBeFocused();
    await field(5).press("a"); finishRelaunch();
    await expect.poll(writes).toEqual(["1","2","3","4","a"]);

    for (const [i,option] of options.entries()) {
      assert(await option.evaluate((o,n) => o.isConnected && o.value===String(n),i+1));
    }
    await hit(panel.locator("#terminal-kill")); await flat([1,2,3,4]);
    await expect(field(1)).toBeFocused();
    await tabs.selectOption("2"); await expect(pane(2).locator(".xterm-rows")).toContainText("History for shell 2");
    await expect(panel.locator("#terminal-status")).toContainText("code 3");
    await hit(panel.locator("#terminal-kill")); await flat([1,3,4]);
    assert.deepEqual(writes(),["1","2","3","4","a"]); assert.deepEqual(calls,[]);
  } finally { await page.close(); }
}
(async()=>{
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false,true]) await verify(browser,touch); }
  finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
