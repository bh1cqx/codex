const assert = require("node:assert/strict");
const { posix } = require("node:path");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, width, height, touch) {
  const page = await browser.newPage({viewport:{width,height},hasTouch:touch,isMobile:touch});
  const first = "/workspace/First", separate = "/workspace/Separate workspace", target = separate + "/Notes Ω";
  const slow = "/workspace/Slow", retired = "/workspace/Retired", raw = "/workspace/Raw\\name\n ";
  const carriage = "/workspace/Carriage\rname";
  const folders = new Map([[first,Array.from({length:145}, (_, i) => "Folder " + String(i).padStart(3,"0"))],
    ["/",["workspace"]], ["/workspace",["First","Separate workspace","Slow","Carriage\rname"]],
    [separate,["Notes Ω"]], [target,[]], [slow,[]], [raw,[]], [carriage,["child"]], [carriage+"/child",[]]]);
  const form = page.locator("#dialog"), field = form.getByLabel("Working directory (optional)");
  const picker = page.locator("#host-directory-dialog"), goTo = picker.getByRole("button",{name:"Go to folder by path"});
  const editor = page.getByRole("dialog",{name:"Go to folder",exact:true});
  const input = editor.getByRole("textbox",{name:"Folder path"}), go = editor.getByRole("button",{name:"Go",exact:true});
  const filter = picker.getByRole("searchbox",{name:"Filter folders"}), address = picker.locator("#host-directory-path");
  const range = picker.locator("#host-directory-range"), use = picker.getByRole("button",{name:"Use this directory"});
  const reads = [], writes = [], errors = [];
  let releaseSlow, socket;
  const hit = el => touch ? el.tap() : el.click();
  const ready = async path => { await expect(address).toHaveText(path); await expect(use).toBeEnabled(); };
  try {
    page.on("pageerror", e => errors.push(e.message));
    await fixture([], ({id,method,peer}) => {
      if (method === "initialize") { socket=peer; peer.send(JSON.stringify({id,result:{userAgent:"codex/0.177.4"}})); return true; }
      if (["thread/start","thread/resume","turn/start","turn/steer"].includes(method)) writes.push(method);
      return false;
    })(page);
    await page.route(origin + "/local-file/directories", async route => {
      const raw = route.request().postDataJSON().path ?? first, path = posix.normalize(raw);
      reads.push(raw);
      if (path === slow) await new Promise(resolve => { releaseSlow = resolve; });
      const entries = folders.get(path);
      await route.fulfill(entries ? {json:{path,parent:path === "/" ? null : posix.dirname(path),root:"/",
        directories:entries.map(name=>({name,path:posix.join(path,name)}))}} : {status:404,json:{error:"Folder unavailable"}}).catch(() => {});
    });
    await page.goto(origin + "/#token=test"); await hit(page.locator("#new-session"));
    const browse = form.getByRole("button",{name:"Browse folders"});
    await field.fill(first); await hit(browse); await ready(first);
    await filter.fill("Folder"); await hit(picker.getByRole("button",{name:"Last folder"}));
    await expect(range).toHaveText("46–145 of 145 folders");
    const offset = () => picker.locator("#host-directory-folders").evaluate(e => e.scrollTop);
    const beforeScroll = await offset(); assert(beforeScroll > 0);
    if (touch) await hit(goTo); else await page.keyboard.press("Control+Shift+G");
    await expect(input).toBeFocused(); await expect(input).toHaveValue(first);
    assert(await input.evaluate(el => el.selectionStart === 0 && el.selectionEnd === el.value.length));
    await input.fill(retired); await hit(go); await expect(editor.getByRole("status")).toHaveText("Folder unavailable");
    await expect(input).toHaveAttribute("aria-invalid","true"); await expect(field).toHaveValue(first);
    await input.press("Escape"); await expect(editor).toHaveCount(0);
    await expect(touch ? goTo : picker.getByRole("button",{name:"Folder 144",exact:true})).toBeFocused();
    await expect(filter).toHaveValue("Folder"); await expect(range).toHaveText("46–145 of 145 folders");
    assert(Math.abs(await offset() - beforeScroll) <= 2);

    await hit(goTo); let prior = reads.length; await input.press("Enter"); await expect(editor).toHaveCount(0);
    await ready(first); assert.deepEqual(reads.slice(prior),[first]); await expect(filter).toHaveValue("Folder");
    await expect(range).toHaveText("46–145 of 145 folders"); assert(Math.abs(await offset() - beforeScroll) <= 2);
    await hit(goTo); await input.fill(slow); await hit(go); await expect.poll(() => typeof releaseSlow).toBe("function");
    await hit(editor.getByRole("button",{name:"Cancel",exact:true})); releaseSlow(); releaseSlow = undefined;
    await expect(editor).toHaveCount(0); await ready(first); await expect(filter).toHaveValue("Folder");

    await hit(goTo); await input.fill(slow); await input.press("Enter"); await expect.poll(() => typeof releaseSlow).toBe("function");
    await input.fill("../Separate workspace/Notes Ω"); await expect(go).toBeEnabled(); prior = reads.length;
    await input.press("Enter"); await expect(editor).toHaveCount(0); await ready(target); releaseSlow(); releaseSlow = undefined;
    assert.deepEqual(reads.slice(prior),[first + "/../Separate workspace/Notes Ω"]);
    await expect(field).toHaveValue(first); await expect(filter).toHaveValue("");
    await hit(picker.getByRole("button",{name:"Parent directory"})); await ready(separate);
    await hit(goTo); await input.fill(raw); await input.press("Enter");
    await expect(editor).toHaveCount(0); await expect(use).toBeEnabled(); assert.equal(reads.at(-1), raw);
    await hit(goTo); await expect(input).toHaveValue(raw); await hit(editor.getByRole("button",{name:"Cancel",exact:true}));
    await hit(goTo); await input.fill("/workspace"); await hit(go); await ready("/workspace");
    await hit(picker.getByRole("button",{name:"Carriage\\rname",exact:true})); await expect(use).toBeEnabled();
    await hit(goTo); await expect(input).toHaveValue("."); await input.fill("./child"); await input.press("Enter");
    await expect(editor).toHaveCount(0); await expect(use).toBeEnabled(); assert.equal(reads.at(-1), carriage + "/./child");
    await hit(goTo); await input.fill("/"); await hit(go); await ready("/");
    await expect(picker.getByRole("button",{name:"Parent directory"})).toBeDisabled(); await expect(goTo).toBeEnabled();
    await hit(goTo); await input.fill(target);
    for (const flags of [{isComposing:true},{keyCode:229},{altKey:true},{ctrlKey:true},{metaKey:true},{shiftKey:true}]) {
      await input.evaluate((el, init) => { for (const type of ["keydown","keyup"]) el.dispatchEvent(new KeyboardEvent(type,{key:"Enter",bubbles:true,cancelable:true,...init})); },flags);
    }
    prior = reads.length; await page.keyboard.down("Enter"); await page.keyboard.down("Enter");
    await input.fill(separate); await page.keyboard.up("Enter"); assert.equal(reads.length,prior); await expect(editor).toBeVisible();
    await input.fill(target); await input.press("Enter"); await ready(target);
    await hit(use); await expect(field).toHaveValue(target); assert.deepEqual(reads.slice(prior),[target,target]);

    await field.fill(retired); await hit(browse); await expect(picker.getByRole("button",{name:"Retry"})).toBeVisible();
    await hit(goTo); await input.fill(first); await input.press("Enter"); await ready(first);
    await hit(goTo); await input.fill(slow); await hit(go); await expect.poll(() => typeof releaseSlow).toBe("function");
    socket.send(JSON.stringify({method:"account/updated",params:{}}));
    await expect(editor).toHaveCount(0); await expect(picker).toBeHidden(); releaseSlow(); releaseSlow = undefined;
    assert.deepEqual(writes,[]); assert.deepEqual(errors,[]);
  } finally { if (releaseSlow) releaseSlow(); await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const [width,height,touch] of [[1200,800,false],[320,568,true],[568,320,true]]) await check(browser,width,height,touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode=1; });
