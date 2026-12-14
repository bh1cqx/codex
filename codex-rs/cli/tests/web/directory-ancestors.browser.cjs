const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, width, height, touch) {
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
  page.setDefaultTimeout(9000);
  const hit = control => touch ? control.tap() : control.click();
  const main = page.locator("#dialog"), picker = page.locator("#host-directory-dialog");
  const field = main.getByLabel("Working directory (optional)");
  const browse = main.getByRole("button", { name: "Browse folders" });
  const address = picker.locator("#host-directory-path");
  const parents = picker.getByRole("button", { name: /^Parent folders for / });
  const menu = picker.getByRole("menu", { name: "Parent folders" });
  const options = menu.getByRole("menuitem"), up = picker.getByRole("button", { name: "Parent directory", exact: true });
  const launch = picker.getByRole("button", { name: "Launch directory", exact: true });
  const use = picker.getByRole("button", { name: "Use this directory", exact: true });
  const folder = name => picker.getByRole("group", {name:"Folders"}).getByRole("button", {name, exact:true});
  const start = "/work", ancestor = start + "/src", branch = ancestor + "/Study Ω/src";
  const deep = branch + "/Evidence/2026";
  const paths = new Map([
    ["/", ["work"]], [start, ["src"]], [ancestor, ["Study Ω", "Release"]],
    [ancestor + "/Study Ω", ["src"]], [branch, ["Evidence"]],
    [branch + "/Evidence", ["2026"]], [deep, []], [ancestor + "/Release", []],
  ]);
  const requests = [], starts = [], errors = [];
  let delay, omitRoot = false;
  try {
    page.on("pageerror", e => errors.push(e.message));
    await fixture(["00000000-0000-4000-8000-000000000001"], ({ method, params }) => {
      if (method === "thread/start") starts.push(params);
      return false;
    })(page);
    await page.route("**/local-file/directories", async route => {
      const path = route.request().postDataJSON().path || start;
      requests.push(path);
      if (delay && path === delay.path) { delay.started(); await delay.wait; }
      const entries = paths.get(path), parent = path === "/" ? null : path.slice(0, path.lastIndexOf("/")) || "/";
      await route.fulfill({status: entries ? 200 : 400, json: entries ? {
        path, parent, ...(!omitRoot && {root:"/"}),
        directories: entries.map(name => ({ name, path: (path === "/" ? "" : path) + "/" + name })),
      } : {error:"Folder unavailable"}}).catch(() => {});
    });
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await hit(page.locator("#new-session"));
    await field.fill(deep);
    await hit(browse);
    await expect(address).toHaveText(deep);
    await expect(parents).toBeEnabled();
    const before = requests.length;
    await hit(parents);
    await expect(options).toHaveCount(6);
    await expect(options.first()).toBeFocused();
    const srcChoices = options.filter({hasText:/^src /});
    await expect(srcChoices).toHaveCount(2);
    const choose = options.filter({hasText:"src " + ancestor}).filter({hasNotText:"Study Ω"});
    await expect(choose).toHaveCount(1);
    assert.equal(requests.length,before);
    if (touch) {
      const box = await choose.boundingBox();
      assert(box.height >= 44 && box.x >= 0 && box.x + box.width <= width && box.y + box.height <= height);
    }
    await options.first().press("Escape");
    await expect(parents).toBeFocused();
    await expect(menu).toBeHidden();
    await expect(picker).toBeVisible();
    await expect(field).toHaveValue(deep);
    await hit(parents);
    if (touch) await hit(choose);
    else {
      await options.first().press("End");
      await expect(options.last()).toBeFocused();
      await options.last().press("ArrowUp");
      await page.keyboard.press("ArrowUp");
      await expect(choose).toBeFocused();
      await page.keyboard.down("Enter");
      await page.keyboard.down("Enter");
      assert.equal(requests.length,before);
      await page.keyboard.up("Enter");
    }
    await expect(address).toHaveText(ancestor);
    await expect(folder("Release")).toBeVisible();
    assert.deepEqual(requests.slice(before),[ancestor]);
    await expect(field).toHaveValue(deep);

    await hit(parents);
    await hit(menu.getByRole("menuitem",{name:"/",exact:true}));
    await expect(folder("work")).toBeVisible();
    await expect(up).toBeDisabled();
    await expect(parents).toBeDisabled();
    await hit(launch);
    await hit(folder("src"));
    await hit(folder("Study Ω"));
    await hit(folder("src"));
    await hit(folder("Evidence"));
    await hit(folder("2026"));
    await hit(parents);
    paths.delete(ancestor);
    await hit(choose);
    await expect(picker.getByRole("status")).toHaveText("Folder unavailable");
    await expect(use).toBeDisabled();
    await expect(parents).toBeDisabled();
    await expect(field).toHaveValue(deep);
    await hit(up);
    await expect(address).toHaveText(start);
    paths.set(ancestor, ["Study Ω", "Release"]);
    await hit(picker.getByRole("button",{name:"Cancel",exact:true}));
    await expect(field).toHaveValue(deep);
    await hit(browse);
    await expect(parents).toBeEnabled();
    await hit(parents);

    // A delayed ancestor read cannot rewrite the path or reopen its menu in a later visit.
    const started = Promise.withResolvers(), pending = Promise.withResolvers();
    delay = {path:ancestor, started:started.resolve, wait:pending.promise};
    await hit(choose);
    await started.promise;
    await hit(picker.getByRole("button",{name:"Cancel",exact:true}));
    await field.fill(start);
    await hit(browse);
    await expect(folder("src")).toBeVisible();
    pending.resolve(); delay = undefined;
    await expect(address).toHaveText(start);
    await expect(menu).toBeHidden();
    await hit(folder("src"));
    await hit(folder("Release"));
    await expect(use).toBeEnabled();
    await hit(use);
    await expect(picker).toBeHidden();
    await expect(field).toHaveValue(ancestor + "/Release");
    assert.deepEqual(starts,[]);

    // Replies from an older host still support normal parent and child navigation.
    omitRoot = true;
    await hit(browse);
    await expect(use).toBeEnabled();
    await expect(parents).toBeDisabled();
    await hit(up);
    await expect(folder("Release")).toBeVisible();
    await hit(picker.getByRole("button",{name:"Cancel",exact:true}));
    await expect(browse).toBeFocused();

    // Keep the leaf in view on long paths while allowing the full address to be read.
    omitRoot = false;
    const longPath = start + "/Project documents/Previous editions".repeat(12) + "/Current draft";
    paths.set(longPath, []);
    await field.fill(longPath);
    await hit(browse);
    await expect(use).toBeEnabled();
    await expect(address).toHaveText(longPath);
    const atEnd = await address.evaluate(el =>
      el.scrollHeight > el.clientHeight && el.scrollTop + el.clientHeight >= el.scrollHeight - 1);
    assert(atEnd, "The current folder should be visible when the address wraps.");
    await address.evaluate(el => { el.scrollTop = 0; });
    assert.equal(await address.evaluate(el => el.scrollTop), 0);
    await hit(parents);
    await expect(options.last()).toHaveText("/");
    await options.first().press("Escape");
    await hit(picker.getByRole("button",{name:"Cancel",exact:true}));
    await expect(field).toHaveValue(longPath);
    assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const [width,height,touch] of [[1200,800,false],[320,500,true],[568,320,true]])
      await check(browser,width,height,touch);
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode=1; });
