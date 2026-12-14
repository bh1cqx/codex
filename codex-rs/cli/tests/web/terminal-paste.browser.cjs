const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, touch) {
  const page = await browser.newPage({viewport:{width:touch ? 390 : 1280,height:780},hasTouch:touch,isMobile:touch});
  const panel = page.locator("#workspace-terminal"), tabs = panel.locator("#terminal-tabs");
  const paste = panel.locator("#terminal-paste");
  const dialog = page.getByRole("dialog",{name:"Paste into terminal",exact:true});
  const text = page.locator("#terminal-paste-text"), submit = page.locator("#terminal-paste-submit");
  const field = n => panel.locator("#terminal-pane-"+n+" .xterm-helper-textarea");
  const hit = el => touch ? el.tap() : el.click();
  const shells = [], inputs = () => shells.map(sh => Buffer.concat(sh.input).toString());
  let firstOpen;
  const setClipboard = (mode,value="") => page.evaluate(([mode,value]) => {
    window.clipboardMode=mode; window.clipboardValue=value;
  },[mode,value]);
  try {
    await page.addInitScript(()=>{
      window.clipboardReads=0;
      Object.defineProperty(navigator,"clipboard",{configurable:true,value:{readText(){
        window.clipboardReads++;
        if (window.clipboardMode==="delay") return new Promise((resolve,reject)=>{
          window.deliverClipboard=resolve; window.denyClipboard=()=>reject(new Error("Unavailable"));
        });
        if (window.clipboardMode==="deny") return Promise.reject(new Error("Unavailable"));
        return Promise.resolve(window.clipboardValue);
      }}});
    });
    await fixture([],({peer,id,method,params})=>{
      const reply=result=>peer.send(JSON.stringify({id,result}));
      if (method==="web/terminal/open") {
        const n=shells.length+1; shells.push({peer,input:[]});
        const opened=()=>{
          reply({shell:"sh",cwd:"/workspace"});
          const mode=n===1?"h":"l";
          peer.send(JSON.stringify({method:"web/terminal/output",params:{data:Buffer.from("\x1b[?2004"+mode+"Ready "+n+"\r\n").toString("base64")}}));
        };
        if (n===1) firstOpen=opened; else opened();
      } else if (method==="web/terminal/write") {
        shells.find(sh=>sh.peer===peer).input.push(Buffer.from(params.data,"base64")); reply({});
      } else if (method==="web/terminal/resize") reply({});
      else return false;
      return true;
    })(page);
    await page.goto(origin+"/#token=test"); await hit(page.locator("#toggle-workspace-terminal"));
    await expect.poll(()=>typeof firstOpen).toBe("function"); await expect(paste).toBeDisabled();
    assert.equal(await page.evaluate(()=>window.clipboardReads),0); firstOpen();
    await expect(panel.locator("#terminal-pane-1 .xterm-rows")).toContainText("Ready 1");
    await expect(paste).toBeEnabled();
    await expect(paste).toHaveAccessibleName("Paste into terminal");
    assert.equal(await paste.evaluate(b=>!!b.closest("#terminal-touch-keys")),touch);
    const words="first\n第二 🧪", bracketed="\x1b[200~first\r第二 🧪\x1b[201~";
    await setClipboard("value",words); await hit(paste);
    await expect.poll(inputs).toEqual([bracketed]); await expect(field(1)).toBeFocused();
    await hit(panel.locator("#terminal-split")); await expect(field(2)).toBeFocused();
    await expect(panel.locator("#terminal-pane-2 .xterm-rows")).toContainText("Ready 2");
    const ctrl=panel.getByRole("button",{name:"Control modifier"});
    if (touch) await hit(ctrl);
    await setClipboard("value","c"); await hit(paste); await expect.poll(inputs).toEqual([bracketed,"c"]);
    if (touch) {
      await expect(ctrl).toHaveAttribute("aria-pressed","false"); await hit(ctrl);
      await field(2).evaluate(el=>{
        const data=new DataTransfer();data.setData("text/plain","a");
        el.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));
      });
      await expect.poll(inputs).toEqual([bracketed,"ca"]); await expect(ctrl).toHaveAttribute("aria-pressed","false");
    }
    const before=inputs(); await setClipboard("value",""); await hit(paste);
    await expect(panel.locator("#terminal-status")).toContainText("clipboard has no text");
    assert.deepEqual(inputs(),before);

    // A slow read cannot deposit text after a round trip to a different shell.
    await setClipboard("delay"); await hit(paste); await expect(paste).toHaveAttribute("aria-busy","true");
    const reads=await page.evaluate(()=>window.clipboardReads);
    await hit(paste); assert.equal(await page.evaluate(()=>window.clipboardReads),reads);
    await tabs.selectOption("1"); await tabs.selectOption("2");
    await page.evaluate(()=>window.deliverClipboard("late")); await expect(field(2)).toBeFocused();
    assert.deepEqual(inputs(),before);
    await hit(paste); await expect(paste).toHaveAttribute("aria-busy","true");
    await hit(panel.locator("#terminal-hide")); await hit(page.locator("#toggle-workspace-terminal"));
    await page.evaluate(()=>window.denyClipboard()); await expect(dialog).toBeHidden();

    await setClipboard("deny"); await hit(paste); await expect(text).toBeFocused(); await expect(submit).toBeDisabled();
    await expect(page.locator("#terminal-paste-target")).toContainText("2");
    await text.fill("canceled"); await hit(page.locator("#terminal-paste-cancel")); await expect(dialog).toBeHidden();
    assert.deepEqual(inputs(),before);
    await hit(paste); await expect(text).toHaveValue(""); await text.fill("one\n二");
    await submit.focus(); await page.keyboard.down("Enter"); await page.keyboard.down("Enter");
    await expect(dialog).toBeVisible(); assert.deepEqual(inputs(),before);
    await page.keyboard.up("Enter"); await expect(field(2)).toBeFocused();
    await expect.poll(inputs).toEqual([bracketed,before[1]+"one\r二"]);

    await hit(paste); await text.fill("old shell");
    shells[1].peer.send(JSON.stringify({method:"web/terminal/exit",params:{exitCode:0}}));
    await expect(dialog).toBeHidden(); await expect(text).toHaveValue(""); await expect(paste).toBeDisabled();
    await tabs.selectOption("1"); await expect(paste).toBeEnabled();
    assert.deepEqual(inputs(),[bracketed,before[1]+"one\r二"]);
  } finally { await page.close(); }
}
(async()=>{
  const browser=await (process.argv.includes("--webkit")?webkit:chromium).launch();
  try { for (const touch of [false,true]) await verify(browser,touch); }
  finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
