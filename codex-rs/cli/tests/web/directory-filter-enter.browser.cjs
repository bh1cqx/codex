const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, width, touch) {
  const page = await browser.newPage({ viewport: {width,height:760}, hasTouch:touch, isMobile:touch });
  const root = "/workspace", composed = "Café", decomposed = "Cafe\u0301";
  const street = "Straße", alternate = "Strasse", month = "Μαΐου", decomposedMonth = month.normalize("NFD");
  const entries = [...Array.from({length:130}, (_, i) => `Earlier ${i} target`), "target", "Invoice draft",
    "Planning", "Planning notes", "REPORT", "Report", "report details", "Group alpha", "Group beta", composed, decomposed, street, alternate, month, decomposedMonth, "Moving folder"].sort();
  const reads = [], writes = [], errors = [];
  let moved = false;
  const picker = page.locator("#host-directory-dialog"), filter = picker.getByRole("searchbox",{name:"Filter folders"});
  const folders = picker.getByRole("group",{name:"Folders",exact:true}), rows = folders.locator(".host-directory-row");
  const field = page.locator("#dialog").getByLabel("Working directory (optional)"), address = picker.locator("#host-directory-path");
  const browse = page.locator("#dialog").getByRole("button",{name:"Browse folders"}), up = picker.getByRole("button",{name:"Parent directory"});
  const use = picker.getByRole("button",{name:"Use this directory"}), hit = el => touch ? el.tap() : el.click();
  async function ready(path) { await expect(address).toHaveText(path); await expect(use).toBeEnabled(); }
  async function open(text, name) {
    const at = reads.length;
    await filter.fill(text); await filter.press("Enter"); await ready(root + "/" + name);
    assert.deepEqual(reads.slice(at), [root + "/" + name]);
    await expect(field).toHaveValue("");
  }
  try {
    page.on("pageerror", e => errors.push(e.message));
    await fixture([], ({id,method,peer}) => {
      if (method === "initialize") { peer.send(JSON.stringify({id,result:{userAgent:"codex/0.177.4"}})); return true; }
      if (["thread/start","thread/resume","turn/start","turn/steer"].includes(method)) writes.push(method);
      return false;
    })(page);
    await page.route(origin + "/local-file/directories", async route => {
      const path = route.request().postDataJSON().path ?? root;
      reads.push(path);
      if (moved && path === root + "/Moving folder") { await route.fulfill({status:404,json:{error:"Folder unavailable"}}); return; }
      const names = path === root ? entries.filter(n => !(moved && n === "Moving folder")) : [];
      await route.fulfill({json:{path,parent:path === root ? "/" : root,root:"/",directories:names.map(name=>({name,path:path+"/"+name}))}});
    });
    await page.goto(origin + "/#token=test"); await hit(page.locator("#new-session")); await hit(browse); await ready(root);
    await expect(filter).toHaveAttribute("enterkeyhint", "go");
    const initial = reads.length;
    await filter.fill("missing"); await filter.press("Enter"); await expect(rows).toHaveCount(0);
    await filter.fill(""); await filter.press("Enter"); await expect(address).toHaveText(root);
    await filter.fill("Invoice");
    await filter.evaluate(node => { node.value = "unlisted"; });
    await filter.press("Enter"); await expect(rows).toHaveCount(0);
    await filter.fill("Invoice");
    for (const flags of [{isComposing:true},{keyCode:229},{shiftKey:true},{ctrlKey:true},{altKey:true},{metaKey:true}]) {
      await filter.evaluate((node, init) => {
        for (const type of ["keydown","keyup"]) node.dispatchEvent(new KeyboardEvent(type,{key:"Enter",bubbles:true,cancelable:true,...init}));
      },flags);
    }
    await page.keyboard.down("Enter"); await page.keyboard.down("Enter"); await expect(address).toHaveText(root);
    await filter.fill("Planning"); await page.keyboard.up("Enter");
    assert.equal(reads.length, initial);
    await open("invoice", "Invoice draft"); await hit(up); await ready(root);
    await expect(filter).toHaveValue("invoice"); await expect(rows).toBeFocused();
    await open("PLANNING", "Planning"); await hit(up); await ready(root);
    await filter.fill("target"); await expect(rows).toHaveCount(100);
    await expect(folders.getByRole("button",{name:"target",exact:true})).toHaveCount(0);
    await open("target", "target"); await hit(up); await ready(root);
    await expect(folders.getByRole("button",{name:"target",exact:true})).toBeFocused();
    await expect(rows).toHaveCount(100);
    const beforeChoice = reads.length;
    await filter.fill("group"); await filter.press("Enter"); await expect(rows.first()).toBeFocused();
    await expect(picker.getByRole("status")).toHaveText("Choose a matching folder to open.");
    await filter.fill("report"); await filter.press("Enter");
    await expect(folders.getByRole("button",{name:"REPORT",exact:true})).toBeFocused();
    assert.equal(reads.length, beforeChoice);
    for (const [query, first, other] of [["STRASSE", street, alternate], [month.toUpperCase(), month, decomposedMonth]]) {
      const start = reads.length;
      await filter.fill(query); await expect(rows).toHaveCount(2); await filter.press("Enter");
      await expect(address).toHaveText(root); await expect(picker.getByRole("status")).toHaveText("Choose a matching folder to open.");
      assert.equal(reads.length, start);
      await hit(folders.getByRole("button", {name:other,exact:true})); await ready(root + "/" + other);
      await hit(picker.getByRole("button",{name:"Back to previous folder",exact:true})); await ready(root);
      await expect(filter).toHaveValue(query); await expect(folders.getByRole("button", {name:other,exact:true})).toBeFocused();
      await open(first, first); await hit(up); await ready(root);
    }
    await open("Report", "Report"); await hit(up); await ready(root);
    await open(decomposed, decomposed); await hit(up); await ready(root);
    await filter.fill("Moving"); await expect(rows).toHaveCount(1); moved = true;
    await filter.press("Enter"); await expect(picker.getByRole("status")).toHaveText("Folder unavailable");
    await expect(use).toBeDisabled(); await expect(field).toHaveValue("");
    await hit(up); await ready(root); await expect(rows).toHaveCount(0);
    await filter.fill("invoice"); await page.keyboard.down("Enter");
    await hit(picker.getByRole("button",{name:"Cancel",exact:true})); await page.keyboard.up("Enter");
    await expect(picker).toBeHidden(); await expect(field).toHaveValue("");
    await hit(browse); await ready(root);
    await open(composed, composed); const beforeUse = reads.length; await hit(use);
    await expect(field).toHaveValue(root+"/"+composed); assert.deepEqual(reads.slice(beforeUse), [root+"/"+composed]);
    assert.deepEqual(writes, []); assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const [width,touch] of [[1200,false],[320,true],[390,true]]) await check(browser,width,touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode=1; });
