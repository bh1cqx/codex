const assert = require("node:assert/strict");
const { posix } = require("node:path");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, width, height, touch) {
  const page = await browser.newPage({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
  const first = "/work/First", second = "/elsewhere/Second";
  const children = Array.from({ length: 145 }, (_, index) => "Folder " + String(index).padStart(3, "0"));
  const listings = new Map([[first, children], [second, ["Notes"]], ["/elsewhere", ["Second"]], ["/work", ["First"]]]);
  const form = page.locator("#dialog"), field = form.getByLabel("Working directory (optional)");
  const picker = page.getByRole("dialog", { name: "Choose a directory" });
  const button = name => picker.getByRole("button", { name, exact: true });
  const back = button("Back to previous folder"), forward = button("Forward to next folder");
  const filter = picker.getByRole("searchbox", { name: "Filter folders" }), folders = picker.getByRole("group", { name: "Folders" });
  const address = picker.locator("#host-directory-path"), use = button("Use this directory");
  const hit = node => touch ? node.tap() : node.click();
  const ready = async path => { await expect(address).toHaveText(path); await expect(use).toBeEnabled(); };
  const travel = async (step, path) => {
    if (touch) await hit(step < 0 ? back : forward); else await page.keyboard.press(step < 0 ? "Alt+ArrowLeft" : "Alt+ArrowRight");
    await ready(path);
  };
  const scroll = () => folders.evaluate(node => node.scrollTop);
  const reads = [], errors = [], writes = [];
  let hold, unblock, socket;
  try {
    page.on("pageerror", error => errors.push(error.message));
    await fixture([], ({ id, method, peer }) => {
      if (method === "initialize") {
        socket = peer; peer.send(JSON.stringify({ id, result: { userAgent: "codex/0.177.4" } })); return true;
      }
      if (["thread/start", "thread/resume", "turn/start", "turn/steer"].includes(method)) writes.push(method);
      return false;
    })(page);
    await page.route(origin + "/local-file/directories", async route => {
      const path = route.request().postDataJSON().path ?? first;
      reads.push(path);
      if (hold === path) { hold = null; await new Promise(resolve => { unblock = resolve; }); }
      const names = listings.get(path);
      await route.fulfill(names ? { json: { path, root: "/", parent: posix.dirname(path),
        directories: names.map(name => ({ name, path: posix.join(path, name) })) } } :
        { status: 404, json: { error: "Folder unavailable" } }).catch(() => {});
    });
    await page.goto(origin + "/#token=test");
    await hit(page.locator("#new-session"));
    const browse = form.getByRole("button", { name: "Browse folders", exact: true });
    await field.fill(first); await hit(browse); await ready(first);
    await expect(back).toBeDisabled(); await expect(forward).toBeDisabled();
    if (touch) for (const control of [back, forward]) {
      const box = await control.boundingBox(); assert(box.width >= 44 && box.height >= 44);
    }
    await filter.fill("Folder"); await hit(button("Last folder"));
    await folders.evaluate(node => { node.scrollTop -= 8; });
    const initialScroll = await scroll(); assert(initialScroll > 0);
    await hit(button("Go to folder by path"));
    const pathField = page.getByRole("textbox", { name: "Folder path" });
    await pathField.fill(second); await pathField.press("Enter"); await ready(second);
    await filter.fill("Not");
    await travel(-1, first); await expect(filter).toHaveValue("Folder");
    await expect(folders.getByRole("button", { name: "Folder 144" })).toBeFocused();
    await expect(picker.locator("#host-directory-range")).toHaveText("46–145 of 145 folders");
    assert(Math.abs(await scroll() - initialScroll) < 2);
    await hit(button("Go to folder by path")); await pathField.press("Enter"); await expect(pathField).toBeHidden(); await ready(first);
    await expect(back).toBeDisabled(); await expect(forward).toBeEnabled();
    await travel(1, second); await expect(filter).toHaveValue("Not");
    listings.set(second, ["Notes", "Notes added"]);
    await hit(button("Parent directory")); await ready("/elsewhere");
    await travel(-1, second); await expect(folders.getByRole("button", { name: "Notes added" })).toBeVisible();
    // A missing entry can be retried after the folder returns or left with Forward.
    listings.delete(first);
    await hit(back); await expect(button("Retry")).toBeVisible(); await expect(use).toBeDisabled();
    await expect(field).toHaveValue(first); await expect(back).toBeDisabled(); await expect(forward).toBeEnabled();
    await travel(1, second);
    await hit(back); await expect(button("Retry")).toBeVisible();
    listings.set(first, children);
    await hit(button("Retry")); await ready(first); await expect(filter).toHaveValue("Folder");
    await travel(1, second);
    hold = first; await hit(back); await expect.poll(() => typeof unblock).toBe("function");
    await travel(1, second); unblock(); unblock = null; await ready(second);
    await expect(filter).toHaveValue("Not");
    await hit(button("Launch directory")); await ready(first); await expect(forward).toBeDisabled();
    await travel(-1, second);
    await hit(use); await expect(field).toHaveValue(second);
    await hit(browse); await ready(second); await expect(back).toBeDisabled(); await expect(forward).toBeDisabled();
    listings.set(second, ["Vanished"]);
    await hit(button("Launch directory")); await ready(first);
    await travel(-1, second);
    await hit(button("Vanished")); await expect(button("Retry")).toBeVisible();
    await travel(-1, second); await expect(back).toBeDisabled(); await expect(forward).toBeEnabled();
    await hit(button("Launch directory")); await ready(first);
    const savedRow = folders.getByRole("button", { name: "Folder 002", exact: true });
    await savedRow.focus(); await hit(button("Go to folder by path"));
    await pathField.fill(second); await pathField.press("Enter"); await expect(pathField).toBeHidden(); await ready(second);
    listings.set(first, Array.from({ length: 2000 }, (_, index) => "Added " + index).concat(children));
    await travel(-1, first);
    await expect(savedRow).toBeFocused(); await expect(folders.locator(".host-directory-row")).toHaveCount(100);
    await expect(picker.locator("#host-directory-range")).toHaveText("2001–2100 of 2145 folders");
    hold = second; await hit(forward); await expect.poll(() => typeof unblock).toBe("function");
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await expect(picker).toHaveCount(0); unblock(); unblock = null;
    assert(reads.filter(path => path === first).length >= 4);
    assert.deepEqual(writes, []); assert.deepEqual(errors, []);
  } finally {
    if (unblock) unblock();
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const [width,height,touch] of [[1200,800,false],[320,568,true],[568,320,true]]) await check(browser,width,height,touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
