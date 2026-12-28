const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const id = "00000000-0000-4000-8000-000000000019";
const old = "a".repeat(64),
  updated = "b".repeat(64);
async function verify(browser, width) {
  const p = await browser.newPage({
    viewport: { width, height: 760 },
    isMobile: width === 320,
    hasTouch: width === 320,
  });
  p.setDefaultTimeout(6500);
  let hold,
    delayed,
    finishSend,
    ownerPending,
    ownerObserved,
    releaseOwner;
  let revision = old,
    peer,
    heads = 0,
    docs = 0;
  await fixture([id], ({ peer: socket, method, id: requestId }) => {
    peer = socket;
    if (method === "web/catalogViews/owner") {
      const reply = () =>
        socket.send(
          JSON.stringify({
            id: requestId,
            result: { owner: "c".repeat(64), accountPrincipal: true },
          }),
        );
      if (ownerObserved) {
        releaseOwner = reply;
        ownerObserved();
      } else reply();
      return true;
    }
    if (method === "turn/start") {
      finishSend = () =>
        socket.send(
          JSON.stringify({
            id: requestId,
            result: {
              turn: { id: "delivered", status: "inProgress", items: [] },
            },
          }),
        );
      return true;
    }
    return false;
  })(p);
  await p.route(`${origin}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/style.css" && route.request().method() === "HEAD") {
      heads++;
      const available = revision;
      if (hold) {
        const wait = hold;
        hold = undefined;
        await wait;
      }
      return route.fulfill({
        status: 200,
        headers: available ? { "X-Codex-Web-Revision": available } : {},
        body: "",
      });
    }
    return route.fallback();
  });
  await p.addInitScript((rev) => {
    sessionStorage.setItem(
      "codex-draft:00000000-0000-4000-8000-000000000077",
      "A draft in an unopened session.",
    );
    document.addEventListener("readystatechange", () => {
      const m = document.querySelector('meta[name="codex-web-revision"]');
      if (m) m.content = sessionStorage.getItem("fixture-revision") || rev;
    });
  }, old);
  p.on("framenavigated", (f) => {
    if (f === p.mainFrame()) docs++;
  });
  const pref = p.locator("#preferences"),
    input = p.locator("#message"),
    reload = p.getByRole("button", { name: "Reload for update" });
  try {
    await p.goto(`${origin}/?thread=${id}#token=test`);
    await p.locator("#message:enabled").waitFor();
    await p.waitForFunction(
      () =>
        document.getElementById("connection")?.dataset.state === "connected",
    );
    async function waitHeads(n) {
      await p.waitForFunction(() => document.fonts.status === "loaded");
      await new Promise((resolve, reject) => {
        const until = Date.now() + 4000;
        const timer = setInterval(() => {
          if (heads === n) {
            clearInterval(timer);
            resolve();
          } else if (Date.now() > until) {
            clearInterval(timer);
            reject(Error(`expected ${n} checks, saw ${heads}`));
          }
        }, 25);
      });
    }
    await waitHeads(1);
    assert.equal(await pref.getAttribute("data-web-update"), null);
    await input.fill("Confirm the inventory count before dispatch.");
    const cycle = async (v) => {
      revision = v;
      const n = heads;
      const previous = peer;
      previous.close({ code: 1001, reason: "Replacement fixture" });
      await waitHeads(n + 1);
      assert.notEqual(peer, previous);
      await p.waitForFunction(
        () =>
          document.getElementById("connection").dataset.state === "connected",
      );
    };
    await cycle(old);
    assert.equal(await pref.getAttribute("data-web-update"), null);
    await cycle(null);
    assert.equal(await pref.getAttribute("data-web-update"), null);
    hold = new Promise((resolve) => {
      delayed = resolve;
    });
    await cycle(updated);
    await cycle(old);
    delayed();
    await p.waitForTimeout(120);
    assert.equal(await pref.getAttribute("data-web-update"), null);
    const navBefore = docs;
    await pref.click();
    const form = p.locator("#dialog");
    const palette = form.locator('select[name="palette"]');
    await palette.selectOption("nord");
    ownerPending = new Promise((resolve) => {
      ownerObserved = resolve;
    });
    hold = new Promise((resolve) => {
      delayed = resolve;
    });
    await cycle(updated);
    await form
      .getByRole("status")
      .filter({ hasText: "Checking the account" })
      .waitFor();
    assert.equal(await palette.isVisible(), false);
    await Promise.race([ownerPending, p.waitForTimeout(6500)]);
    assert(releaseOwner, "The host received the Preferences owner check");
    ownerObserved = undefined;
    releaseOwner();
    await form.locator('select[name="palette"]:enabled:visible').waitFor();
    await palette.focus();
    assert(await palette.evaluate((field) => field === document.activeElement));
    delayed();
    await p.locator("#preferences[data-web-update]").waitFor();
    assert.equal(docs, navBefore);
    assert.equal(
      await input.inputValue(),
      "Confirm the inventory count before dispatch.",
    );
    assert.match(await pref.getAttribute("aria-label"), /update available/i);
    assert.equal(await palette.inputValue(), "nord");
    assert(await reload.isDisabled());
    assert(await palette.evaluate((field) => field === document.activeElement));
    const checks = heads;
    peer.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { threadId: id, status: { type: "idle" } },
      }),
    );
    await p.waitForTimeout(180);
    assert.equal(heads, checks);
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    await cycle(null);
    await p.waitForFunction(
      () =>
        !document.getElementById("preferences").hasAttribute("data-web-update"),
    );
    await cycle(updated);
    await p.locator("#preferences[data-web-update]").waitFor();
    await cycle(old);
    await p.waitForFunction(
      () =>
        !document.getElementById("preferences").hasAttribute("data-web-update"),
    );
    await cycle(updated);
    await p.locator("#preferences[data-web-update]").waitFor();
    await pref.click();
    await reload.waitFor();
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    const requestId = 811;
    peer.send(
      JSON.stringify({
        method: "item/tool/requestUserInput",
        id: requestId,
        params: {
          threadId: id,
          turnId: "inspection",
          itemId: "location",
          questions: [
            {
              id: "aisle",
              header: "Inspect",
              question: "Which aisle?",
              isOther: true,
              options: [{ label: "West", description: "West side" }],
            },
          ],
        },
      }),
    );
    const question = p.locator("#requests .feedback-request");
    await question.getByRole("radio", { name: /^West/ }).check();
    await pref.click();
    await reload.click();
    await form
      .getByRole("alert")
      .filter({ hasText: "unfinished answer" })
      .waitFor();
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    const own = question.getByLabel("Your own answer");
    await own.fill("Inspect the east warehouse.");
    await pref.click();
    await reload.click();
    await form
      .getByRole("alert")
      .filter({ hasText: "unfinished answer" })
      .waitFor();
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(await own.inputValue(), "Inspect the east warehouse.");
    peer.send(
      JSON.stringify({
        method: "serverRequest/resolved",
        params: { threadId: id, requestId },
      }),
    );
    await question.waitFor({ state: "detached" });
    await p.locator("#image-files").setInputFiles({
      name: "dispatch.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4MzMNAAQAAcw+Mn8tAAAAAElFTkSuQmCC",
        "base64",
      ),
    });
    await p.getByRole("button", { name: "Remove dispatch.png" }).waitFor();
    await p.locator("#send").click();
    await pref.click();
    await reload.click();
    await form
      .getByRole("alert")
      .filter({ hasText: "finish sending" })
      .waitFor();
    assert(finishSend);
    finishSend();
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    await input.fill("Confirm the inventory count before dispatch.");
    await pref.click();
    await reload.waitFor();
    const draftKey = `codex-draft:${id}`;
    await p.evaluate((key) => sessionStorage.removeItem(key), draftKey);
    await reload.click();
    await form
      .getByRole("alert")
      .filter({ hasText: "Save or send the draft" })
      .waitFor();
    assert.equal(docs, navBefore);
    await p.evaluate(({ key, value }) => sessionStorage.setItem(key, value), {
      key: draftKey,
      value: await input.inputValue(),
    });
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    await p.evaluate(() => {
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("codex-attachment-body:"))
          throw new DOMException("Full", "QuotaExceededError");
        return save.call(this, key, value);
      };
    });
    await p.evaluate(() => {
      const read = FileReader.prototype.readAsDataURL;
      FileReader.prototype.readAsDataURL = function (file) {
        window.finishImageRead = () => read.call(this, file);
      };
    });
    await p.locator("#image-files").setInputFiles({
      name: "inventory.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4MzMNAAQAAcw+Mn8tAAAAAElFTkSuQmCC",
        "base64",
      ),
    });
    const remove = p.getByRole("button", { name: "Remove inventory.png" });
    await remove.waitFor();
    await pref.click();
    await reload.click();
    await form.getByRole("alert").filter({ hasText: "attachments" }).waitFor();
    assert.equal(docs, navBefore);
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    await p.evaluate(() => window.finishImageRead());
    await p
      .getByTitle(/could not save inventory.png/)
      .waitFor({ state: "attached" });
    await pref.click();
    await reload.click();
    await form.getByRole("alert").filter({ hasText: "attachments" }).waitFor();
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    await remove.click();
    await pref.click();
    const backup = await p.evaluate(() =>
      sessionStorage.getItem("codex-web-token"),
    );
    await p.evaluate(() => sessionStorage.removeItem("codex-web-token"));
    await reload.click();
    await form
      .getByRole("alert")
      .filter({ hasText: "could not save its connection" })
      .waitFor();
    assert.equal(docs, navBefore);
    await p.evaluate(
      ({ token, available }) => {
        sessionStorage.setItem("codex-web-token", token);
        sessionStorage.setItem("fixture-revision", available);
      },
      { token: backup, available: updated },
    );
    await Promise.all([p.waitForNavigation(), reload.click()]);
    await p.locator("#message:enabled").waitFor();
    assert.equal(
      await input.inputValue(),
      "Confirm the inventory count before dispatch.",
    );
    await waitHeads(checks + 5);
    assert.equal(await pref.getAttribute("data-web-update"), null);
    assert.equal(new URL(p.url()).searchParams.get("thread"), id);
    assert.equal(docs, navBefore + 1);
  } finally {
    await p.close();
  }
}
async function verifyDetachedSession(browser, olderPage = false) {
  const page = await browser.newPage({
    viewport: { width: 320, height: 760 },
    isMobile: true,
    hasTouch: true,
  });
  let revision = updated;
  let peer;
  let heads = 0;
  await fixture([id], (request) => {
    peer = request.peer;
    if (request.method === "initialize") {
      peer.send(JSON.stringify({ id: request.id, result: { userAgent: "fixture/0.181.0", webUiRevision: revision } }));
      return true;
    }
    return false;
  })(page);
  await page.route(`${origin}/style.css`, (route) => {
    if (route.request().method() !== "HEAD") return route.fallback();
    heads++;
    return route.fulfill({ headers: { "X-Codex-Web-Revision": old } });
  });
  await page.addInitScript(({ loaded, olderPage }) => {
    document.addEventListener("readystatechange", () => {
      document.querySelector('meta[name="codex-web-revision"]').content =
        loaded;
      if (olderPage) document.getElementById("session-preferences")?.remove();
    });
  }, { loaded: old, olderPage });
  try {
    await page.goto(`${origin}/?view=session&thread=${id}#token=fixture`);
    if (olderPage) {
      await page.locator("#message:enabled").waitFor();
      await page.getByRole("button", { name: "Session actions", exact: true }).tap();
      assert.equal(await page.locator("#thread-actions[data-web-update]").count(), 0);
      return;
    }
    const trigger = page.getByRole("button", {
      name: "Session actions · Web console update available",
      exact: true,
    });
    await trigger.tap();
    await page
      .getByRole("menuitem", {
        name: "Preferences · Update available",
        exact: true,
      })
      .tap();
    await page
      .getByRole("button", { name: "Reload for update", exact: true })
      .waitFor();
    await page.keyboard.press("Escape");
    assert(await trigger.evaluate((n) => n === document.activeElement));
    revision = old;
    await peer.close({ code: 1001, reason: "Original UI restored" });
    const unchanged = page.getByRole("button", {
      name: "Session actions",
      exact: true,
    });
    await unchanged.tap();
    await page
      .getByRole("menuitem", { name: "Preferences…", exact: true })
      .waitFor();
    assert.equal(heads, 0);
  } finally {
    await page.close();
  }
}
if (require.main === module)
  (async () => {
    const e = process.argv.includes("--webkit") ? webkit : chromium;
    const b = await e.launch();
    try {
      for (const width of [320, 1240]) await verify(b, width);
      await verifyDetachedSession(b);
      await verifyDetachedSession(b, true);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exit(1);
  });
