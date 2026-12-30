const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const root = "/workspace";
const names = Array.from({ length: 407 }, (_, i) => `Project ${String(i).padStart(3, "0")} ${i % 2 ? "Green" : "Blue"}${i % 11 ? "" : " long folder name".repeat(6)}`);

async function check(browser, width, height, touch) {
  const page = await browser.newPage({ viewport: {width, height}, hasTouch: touch, isMobile: touch });
  const picker = page.locator("#host-directory-dialog"), folders = picker.getByRole("group", {name:"Folders",exact:true});
  const rows = folders.locator(".host-directory-row"), focused = folders.locator(".host-directory-row:focus");
  const filter = picker.getByRole("searchbox", {name:"Filter folders"}), range = picker.locator("#host-directory-range");
  const first = picker.getByRole("button", {name:"First folder",exact:true}), last = picker.getByRole("button", {name:"Last folder",exact:true});
  const hit = control => touch ? control.tap() : control.click();
  const reads = [], writes = [], errors = [];
  const inView = () => focused.evaluate(row => {
    const list = row.parentElement, bounds = list.getBoundingClientRect(), box = row.getBoundingClientRect();
    return box.bottom > bounds.top && box.top < bounds.bottom &&
      (box.height > list.clientHeight || (box.top >= bounds.top - 2 && box.bottom <= bounds.bottom + 2));
  });
  async function extend(button, target) {
    const existing = await folders.evaluateHandle(list => [...list.querySelectorAll(".host-directory-row")]);
    await hit(folders.getByRole("button", { name: button }));
    await expect(focused).toHaveText(target);
    assert(await existing.evaluate(previous => previous.every(row => row.isConnected)));
    await existing.dispose();
  }
  try {
    page.on("pageerror", e => errors.push(e.message));
    await fixture([], ({id, method, peer}) => {
      if (method === "initialize") { peer.send(JSON.stringify({id,result:{userAgent:"codex/0.177.4"}})); return true; }
      if (["thread/start","thread/resume","turn/start","turn/steer"].includes(method)) writes.push(method);
      return false;
    })(page);
    await page.route(origin + "/local-file/directories", async route => {
      const path = route.request().postDataJSON().path ?? root;
      reads.push(path);
      const entries = path === root ? names : [];
      await route.fulfill({json:{path, parent:path === root ? "/" : root, root:"/", directories:entries.map(name=>({name,path:path+"/"+name}))}});
    });
    await page.goto(origin + "/#token=test");
    await hit(page.locator("#new-session"));
    const form = page.locator("#dialog"), field = form.getByLabel("Working directory (optional)");
    await hit(form.getByRole("button", {name:"Browse folders"}));
    await expect(range).toHaveText("1–100 of 407 folders");
    await expect(rows).toHaveCount(100);
    if (touch) assert((await last.boundingBox()).height >= 44);
    await filter.focus(); await filter.press("ArrowDown");
    await expect(focused).toHaveText(names[0]);
    const pageTarget = await focused.evaluate(firstRow => {
      const group = firstRow.parentElement, top = firstRow.getBoundingClientRect().top;
      const visible = [...group.querySelectorAll(".host-directory-row")].filter(row => row.getBoundingClientRect().top - top < group.clientHeight);
      return (visible.length > 1 ? visible.at(-1) : firstRow.nextElementSibling).textContent;
    });
    await focused.press("PageDown");
    await expect(focused).toHaveText(pageTarget);
    assert(await inView());
    await focused.press("PageUp");
    await expect(focused).toHaveText(names[0]);
    await rows.nth(99).focus(); await page.keyboard.press("PageDown");
    await expect.poll(async () => names.indexOf(await focused.innerText())).toBeGreaterThan(99);
    assert(await inView());
    assert((await rows.count()) <= 200);
    await extend("Show more folders", names[200]);
    await expect(range).toHaveText("1–300 of 407 folders");
    const edge = await rows.last().elementHandle();
    await rows.last().focus();
    await page.keyboard.press("ArrowDown");
    await expect(focused).toHaveText(names[300]);
    await expect(range).toHaveText("201–400 of 407 folders");
    assert.deepEqual(await rows.allTextContents(), names.slice(200, 400));
    assert(await edge.evaluate(row => row.isConnected));
    await edge.dispose();
    assert(await inView());
    await focused.press("End");
    await expect(focused).toHaveText(names.at(-1));
    await expect(range).toHaveText("308–407 of 407 folders");
    await expect(rows).toHaveCount(100);
    assert(await inView());
    await rows.first().focus(); await page.keyboard.press("PageUp");
    await expect.poll(async () => names.indexOf(await focused.innerText())).toBeLessThan(307);
    assert(await inView());
    await focused.press("Home");
    await expect(focused).toHaveText(names[0]);
    await focused.press("ArrowUp"); await expect(filter).toBeFocused();
    await filter.fill("Blue");
    await filter.press("Home"); await expect(filter).toBeFocused();
    await expect(range).toHaveText("1–100 of 204 folders");
    await hit(last); await expect(focused).toHaveText(names.at(-1));
    await expect(range).toHaveText("105–204 of 204 folders");
    await extend("Show earlier folders", names[206]);
    await hit(first); await expect(focused).toHaveText(names[0]);
    for (const flags of [{altKey:true},{metaKey:true},{ctrlKey:true},{shiftKey:true},{isComposing:true},{keyCode:229}]) {
      assert(await focused.evaluate((row, init) => row.dispatchEvent(new KeyboardEvent("keydown", {key:"PageDown",bubbles:true,cancelable:true,...init})),flags));
    }
    await hit(last); await expect(focused).toHaveText(names.at(-1));
    assert.deepEqual(reads, [root]);
    await focused.press("Enter");
    await expect(picker.locator("#host-directory-path")).toHaveText(root + "/" + names.at(-1));
    await expect(last).toBeHidden(); await expect(field).toHaveValue("");
    await hit(picker.getByRole("button", {name:"Parent directory"}));
    await expect(filter).toHaveValue("Blue");
    await expect(focused).toHaveText(names.at(-1));
    await expect(focused).toHaveAttribute("aria-description", "Previously opened folder");
    await expect(rows).toHaveCount(100); assert(await inView());
    await filter.fill("no such folder"); await expect(rows).toHaveCount(0); await expect(last).toBeHidden();
    await filter.press("ArrowDown"); await expect(filter).toBeFocused();
    await filter.fill(names[406]); await filter.press("ArrowDown"); await focused.press("Enter");
    await hit(picker.getByRole("button", {name:"Use this directory"}));
    await expect(field).toHaveValue(root + "/" + names[406]);
    assert.deepEqual(reads, [root, root+"/"+names[406], root, root+"/"+names[406], root+"/"+names[406]]);
    assert.deepEqual(writes, []); assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const [width,height,touch] of [[1200,800,false],[320,568,true],[568,320,true]]) await check(browser,width,height,touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode=1; });
