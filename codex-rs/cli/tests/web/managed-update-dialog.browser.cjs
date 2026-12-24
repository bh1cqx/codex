const assert = require("node:assert/strict");
const { chromium, expect, webkit } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000082";
const notice = "Web update pending. Finish here and close this dialog to continue.";

async function check(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 360 : 1200, height: touch ? 700 : 800 },
    hasTouch: touch,
    isMobile: touch,
  });
  const errors = [], ballots = [];
  let peer;
  page.on("pageerror", error => errors.push(error.message));
  try {
    await fixture([id], request => {
      if (request.method === "initialize") {
        peer = request.peer;
        peer.send(JSON.stringify({id: request.id, result:{webDaemonDrain:true, webSavedOpening:true}}));
        return true;
      }
      if (request.method !== "thread/resume" && request.method !== "thread/read") return false;
      request.peer.send(JSON.stringify({ id: request.id, result: {
        thread: { id, name: "Field survey", cwd: "/project", source: "cli", ephemeral: false,
          historyMode: "paginated", canAcceptDirectInput: true, status: { type: "idle" } },
        initialTurnsPage: { data: [{
          id: "survey", status: "completed", itemsView: "full", items: [
            { id: "question", type: "userMessage", content: [{type:"text",text:"Inspect basalt"}] },
            { id: "answer", type: "agentMessage", text: "One sample recorded." },
          ],
        }], nextCursor: null },
      }}));
      return true;
    }, origin, (method, params) => {
      if (method.startsWith("web/restart/")) ballots.push({ method, ...params });
    })(page);
    await page.goto(origin + "/?thread=" + id + "#token=test");
    await page.getByText("One sample recorded.", {exact:true}).waitFor();
    const open = async () => {
      const hit = locator => touch ? locator.tap() : locator.click();
      await hit(page.locator("#thread-actions"));
      await hit(page.getByRole("menuitem", { name: "Turn outline", exact: true }));
    };
    const check = round => peer.send(JSON.stringify({ method: "web/restart/check", params: {round} }));
    const until = (method, round) => expect.poll(() => ballots.some(m => m.method === method && m.round === round)).toBe(true);
    const drain = (draining, runningTurns) => peer.send(JSON.stringify({
      method:"web/daemon/drainState", params:{draining, drainId:draining ? "managed" : null, canForce:draining, runningTurns}
    }));
    // Modal changes must also reposition the banner when the app's next render is suspended.
    await page.evaluate(() => {
      const raf = window.requestAnimationFrame;
      window.requestAnimationFrame = callback => raf.call(window, stamp => {
        if (callback.name === "render" && window.holdRender) window.heldRender = callback;
        else callback(stamp);
      });
    });
    drain(true, 3);
    await expect(page.locator("body > #daemon-drain")).toBeVisible();
    await page.getByRole("button",{name:"Preferences",exact:true}).click();
    const preferences = page.getByRole("dialog",{name:"Preferences",exact:true});
    await expect(preferences).toBeVisible();
    await page.locator("#web-theme").focus();
    await page.evaluate(() => { window.holdRender = true; });
    await page.evaluate(() => {
      const dialog = document.createElement("dialog");
      dialog.setAttribute("aria-label", "Nested options");
      dialog.innerHTML = '<button type="button">Close options</button>';
      dialog.querySelector("button").onclick = () => dialog.close();
      document.body.append(dialog);
      dialog.showModal();
    });
    const nested = page.getByRole("dialog",{name:"Nested options"});
    drain(true, 2);
    await expect(nested.locator("#daemon-drain-progress")).toHaveText("2 active turns");
    await expect(nested.getByRole("button",{name:"Force restart now"})).toBeEnabled();
    await expect(nested.getByRole("button",{name:"Close options"})).toBeFocused();
    await nested.getByRole("button",{name:"Close options"}).click();
    await expect(preferences.locator("#daemon-drain-progress")).toHaveText("2 active turns");
    await expect(page.locator("#web-theme")).toBeFocused();
    await page.evaluate(() => {
      window.holdRender = false;
      window.heldRender?.(performance.now());
      document.querySelector('dialog[aria-label="Nested options"]').remove();
      document.getElementById("dialog").close();
    });
    await expect(page.locator("body > #daemon-drain")).toBeVisible();
    drain(false);
    await expect(page.locator("#daemon-drain")).toBeHidden();
    await open();
    const outline = page.getByRole("dialog", { name: "Turn outline" });
    await expect(outline.getByRole("combobox", {name:"Turn outline", exact:true})).toBeFocused();
    const focused = await page.evaluate(() => document.activeElement.id);
    check(1);
    await until("web/restart/vote", 1);
    const status = outline.getByRole("status").filter({hasText: notice});
    await expect(status).toBeVisible();
    const force = outline.getByRole("button", {name:"Force restart now"});
    await expect(force).toBeHidden();
    peer.send(JSON.stringify({method:"web/daemon/drainState", params:{draining:true, drainId:"managed", canForce:true, runningTurns:2}}));
    await expect(force).toBeEnabled();
    await expect(outline.getByText("2 active turns", {exact:true})).toBeVisible();
    assert.equal(await page.evaluate(() => document.activeElement.id), focused);
    peer.send(JSON.stringify({method:"web/daemon/drainState", params:{draining:false, drainId:null, canForce:false}}));
    await expect(force).toBeHidden();
    const box = await status.boundingBox();
    assert(box.y >= 0 && box.x >= 0 && box.x + box.width <= (touch ? 360 : 1200));
    await page.evaluate(() => {
      const child = document.createElement("dialog");
      child.setAttribute("aria-label", "Item details");
      child.innerHTML = "<button>Close details</button>";
      child.querySelector("button").onclick = () => child.close();
      child.addEventListener("close", () => child.remove(), {once:true});
      document.body.append(child);
      child.showModal();
    });
    const inner = page.getByRole("dialog", {name:"Item details"});
    await expect(inner.getByRole("status").filter({hasText:notice})).toBeVisible();
    await inner.getByRole("button").click();
    await expect(status).toBeVisible();
    assert(!ballots.some(m => m.method === "web/restart/retry"));
    await page.keyboard.press("Escape");
    await until("web/restart/retry", 1);
    await expect(page.locator("#web-restart-waiting")).toBeHidden();
    assert.deepEqual(ballots.filter(m => m.method === "web/restart/retry").map(m => m.round), [1]);
    check(2);
    await until("web/restart/vote", 2);
    assert.deepEqual(ballots.filter(m => m.method === "web/restart/vote").map(m => [m.ready, m.reason]), [
      [false, "dialog"], [true, undefined],
    ]);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false,true]) await check(browser, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
