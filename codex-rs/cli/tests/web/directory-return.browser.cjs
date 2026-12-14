const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, width, height, touch) {
  const page = await browser.newPage({ viewport: {width, height}, isMobile: touch, hasTouch: touch });
  page.setDefaultTimeout(10000);
  const hit = node => touch ? node.tap() : node.click();
  const main = page.locator("#dialog"), picker = page.locator("#host-directory-dialog");
  const field = main.getByLabel("Working directory (optional)"), browse = main.getByRole("button",{name:"Browse folders"});
  const folders = picker.getByRole("group",{name:"Folders"}), filter = picker.getByRole("searchbox",{name:"Filter folders"});
  const up = picker.getByRole("button",{name:"Parent directory"}), use = picker.getByRole("button",{name:"Use this directory"});
  const cancel = picker.getByRole("button",{name:"Cancel",exact:true}), more = folders.getByRole("button",{name:"Show more folders"});
  const folder = name => folders.getByRole("button",{name,exact:true});
  const base = "/workspace", parent = base + "/Sample folders", name = "Folder 147", target = parent + "/" + name;
  const deep = target + "/Draft Ω", names = Array.from({length:160}, (_, i) => "Folder " + String(i + 1).padStart(3,"0"));
  const paths = new Map([[base,["Sample folders"]],[parent,names],[target,["Draft Ω"]],[deep,[]]]);
  const reads = [], writes = [], errors = [];
  let fail = false, hold, launchPath = base;
  async function ready(path) {
    await expect(picker.locator("#host-directory-path")).toHaveText(path);
    await expect(use).toBeEnabled();
  }
  const offset = () => folders.evaluate(el => el.scrollTop);
  const onScreen = control => control.evaluate(el => {
    const r = el.getBoundingClientRect(), container = el.parentElement.getBoundingClientRect();
    return r.top >= container.top - 1 && r.bottom <= container.bottom + 1;
  });
  try {
    page.on("pageerror", e => errors.push(e.message));
    await fixture(["00000000-0000-4000-8000-000000000001"], ({method}) => {
      if (["thread/start","turn/start","thread/fork"].includes(method)) writes.push(method);
      return false;
    })(page);
    await page.route("**/local-file/directories", async route => {
      const path = route.request().postDataJSON().path || launchPath;
      reads.push(path);
      if (hold && path === parent) {
        const wait = hold;
        hold = null;
        wait.started();
        await wait.response;
      }
      const entries = paths.get(path);
      if (!entries || (fail && path === parent)) {
        fail = false;
        return route.fulfill({status:400,json:{error:"Folder unavailable"}}).catch(() => {});
      }
      await route.fulfill({json:{path,parent:path.slice(0,path.lastIndexOf("/"))||"/",root:"/",
        directories:entries.map(name => ({name,path:path+"/"+name}))}}).catch(() => {});
    });
    await page.goto(origin + "/#token=test");
    await hit(page.locator("#new-session"));
    await expect(field).toHaveValue("");
    await hit(browse);
    await ready(base);
    await hit(folder("Sample folders"));
    await ready(parent);
    await filter.fill("147");
    await hit(folder(name));
    await ready(target);
    let before = reads.length;
    await hit(up);
    await ready(parent);
    await expect(filter).toHaveValue("147");
    await expect(folder(name)).toBeFocused();
    assert.deepEqual(reads.slice(before),[parent]);
    await expect(field).toHaveValue("");

    await hit(folder(name));
    await ready(target);
    await filter.fill("drA");
    await hit(folder("Draft Ω"));
    await ready(deep);
    await hit(picker.getByRole("button",{name:/^Parent folders for /}));
    before = reads.length;
    await hit(picker.getByRole("menuitem",{name:"Sample folders "+parent,exact:true}));
    await ready(parent);
    await expect(filter).toHaveValue("147");
    await expect(folder(name)).toBeFocused();
    assert.deepEqual(reads.slice(before),[parent]);

    await filter.fill("");
    await hit(more);
    await folder(name).scrollIntoViewIfNeeded();
    const savedOffset = await offset();
    assert(savedOffset > 0);
    await hit(folder(name));
    await ready(target);
    await hit(up);
    await ready(parent);
    await expect(folders.locator(".host-directory-row")).toHaveCount(160);
    await expect(folder(name)).toBeFocused();
    assert(await onScreen(folder(name)));
    assert(await folder(name).evaluate(el => {
      const style = getComputedStyle(el);
      return style.outlineStyle !== "none" && parseFloat(style.outlineWidth) >= 2;
    }), "The folder that regained focus should be visible after a click or tap.");
    await expect(folder(name)).toHaveAttribute("aria-description", "Previously opened folder");
    assert(Math.abs(await offset() - savedOffset) <= 1);

    // The host can insert enough earlier siblings to move the old child to another page.
    await hit(folder(name));
    await ready(target);
    paths.set(parent,[...Array.from({length:120}, (_,i) => "Archive "+i), ...names]);
    fail = true;
    await hit(up);
    await expect(picker.getByRole("status")).toHaveText("Folder unavailable");
    await expect(use).toBeDisabled();
    await hit(picker.getByRole("button",{name:"Retry"}));
    await ready(parent);
    await expect(folder(name)).toBeFocused();
    assert(await onScreen(folder(name)));
    await expect(folder("Archive 0")).toHaveCount(1);
    await expect(field).toHaveValue("");

    await filter.fill("147");
    await hit(folder(name));
    await ready(target);
    paths.set(parent,names.filter(item => item !== name));
    await hit(up);
    await ready(parent);
    await expect(filter).toHaveValue("147");
    await expect(folder(name)).toHaveCount(0);
    await expect(filter).toBeFocused();
    await expect(picker.getByRole("status")).toContainText("no longer listed");

    paths.set(parent,names);
    await hit(picker.getByRole("button",{name:"Launch directory"}));
    await ready(base);
    await hit(folder("Sample folders"));
    await ready(parent);
    await expect(filter).toHaveValue("");
    await filter.fill("147");
    await hit(folder(name));
    await ready(target);
    const started = Promise.withResolvers(), pending = Promise.withResolvers();
    hold = {started:started.resolve,response:pending.promise};
    await hit(up);
    await started.promise;
    await hit(cancel);
    await expect(field).toHaveValue("");
    await field.fill(parent);
    await hit(browse);
    await ready(parent);
    pending.resolve();
    await expect(filter).toHaveValue("");
    await expect(folders.locator(".host-directory-row")).toHaveCount(100);
    await expect(folder(name)).toHaveCount(0);
    assert.equal(await offset(),0);
    await hit(cancel);
    await expect(field).toHaveValue(parent);

    // Returning from another sibling must not focus a child visited on a different route.
    launchPath = parent + "/Folder 002";
    paths.set(launchPath,[]);
    await hit(browse);
    await ready(parent);
    await filter.fill("147");
    await hit(folder(name));
    await ready(target);
    await hit(picker.getByRole("button",{name:"Launch directory"}));
    await ready(launchPath);
    await hit(up);
    await ready(parent);
    await expect(filter).toHaveValue("");
    await expect(folder(name)).toHaveCount(0);
    await expect(folders.locator(".host-directory-row")).toHaveCount(100);
    await hit(cancel);
    await expect(field).toHaveValue(parent);
    assert.deepEqual(writes,[]);
    assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const item of [[1200,800,false],[390,780,true],[568,320,true]]) await check(browser,...item); }
  finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode=1; });
