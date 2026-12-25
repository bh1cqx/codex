const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000131";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4MzMNAAQAAcw+Mn8tAAAAAElFTkSuQmCC",
  "base64",
);

async function run(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1280, height: 760 },
    hasTouch: phone,
    isMobile: phone,
  });
  try {
    let peer;
    let principal = "a";
    let hold = false;
    const checks = [];
    const deliveries = [];
    const busyOwners = [];
    const decisions = [];
    const approvalId = 72;
    let pendingApproval;
    await fixture([id], (frame) => {
      peer = frame.peer;
      const respond = (result) =>
        frame.peer.send(JSON.stringify({ id: frame.id, result }));
      if (!frame.method && frame.id === approvalId) {
        pendingApproval = undefined;
        decisions.push(frame.response);
        return true;
      }
      if (frame.method === "web/catalogViews/owner") {
        if (hold && checks.length) {
          busyOwners.push(frame.id);
          frame.peer.send(JSON.stringify({
            id: frame.id,
            error: { code: -32000, message: "Another saved views request is in progress." },
          }));
          return true;
        }
        const owner = principal.repeat(64);
        const reply = () => respond({ owner, accountPrincipal: true });
        if (hold) checks.push(reply);
        else reply();
        return true;
      }
      if (["turn/start", "turn/steer", "thread/queue/add"].includes(frame.method)) {
        deliveries.push(frame.method);
      }
      if (frame.method === "thread/resume") {
        respond({
          thread: {
            id,
            name: "Shared local conversation",
            canAcceptDirectInput: true,
          },
          initialTurnsPage: {
            data: [{
              id: "t",
              status: "completed",
              items: [{ id: "reply", type: "agentMessage", text: "Saved local reply" }],
            }],
            nextCursor: null,
          },
        });
        // A native resume replays unresolved approvals after the thread response.
        if (pendingApproval) peer.send(JSON.stringify(pendingApproval));
        return true;
      }
      return false;
    })(page);
    const editor = page.locator("#message");
    const images = page.locator("#attachments .attachment-name");
    const waitUntil = async (condition) => {
      for (let i = 0; i < 150 && !condition(); i++) await page.waitForTimeout(20);
      assert.ok(condition());
    };
    const ready = async () => {
      await page.locator("#messages").getByText("Saved local reply").waitFor();
      await page.waitForFunction(() => !document.getElementById("workspace").inert);
    };
    const change = (owner) => {
      principal = owner;
      peer.send(JSON.stringify({ method: "account/updated", params: {} }));
    };
    await page.addInitScript((id) => {
      if (!sessionStorage.getItem("fixture-seeded")) {
        sessionStorage.setItem("fixture-seeded", "1");
        sessionStorage.setItem(`codex-draft:${id}`, "Draft belonging to A");
      }
    }, id);
    hold = true;
    await page.goto(`${origin}/?thread=${id}#token=test`);
    await waitUntil(() => checks.length === 1);
    change("a");
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.deepEqual(busyOwners, [], "The new owner request overlapped the first");
    checks.shift()();
    await waitUntil(() => checks.length === 1);
    assert.ok(await editor.isHidden());
    hold = false;
    checks.shift()();
    await ready();
    assert.equal(await editor.inputValue(), "Draft belonging to A");
    await page.locator("#image-files").setInputFiles({
      name: "owner-a.png",
      mimeType: "image/png",
      buffer: png,
    });
    await images.getByText("owner-a.png", { exact: true }).waitFor();
    await editor.focus();
    await editor.evaluate((node) => node.setSelectionRange(1, 1));
    hold = true;
    change("a");
    await waitUntil(() => checks.length === 1);
    await page.locator("#account-transition").waitFor();
    await page.keyboard.type("z");
    assert.equal(await editor.inputValue(), "Draft belonging to A");
    hold = false;
    checks.shift()();
    await ready();
    await page.keyboard.type("x");
    assert.equal(await editor.inputValue(), "Dxraft belonging to A");
    await editor.press("Backspace");

    pendingApproval = {
      id: approvalId,
      method: "item/commandExecution/requestApproval",
      params: { threadId: id, turnId: "t", itemId: "example", command: "ls", availableDecisions: ["accept", "decline"] },
    };
    peer.send(JSON.stringify(pendingApproval));
    const allow = page.locator(".approval-request").getByRole("button", { name: "Allow once", exact: true });
    await allow.focus();
    hold = true;
    change("a");
    await waitUntil(() => checks.length === 1);
    await page.locator("#account-transition").waitFor();
    assert.ok(await allow.isHidden());
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.deepEqual(decisions, []);
    hold = false;
    checks.shift()();
    await ready();
    const deny = page.locator(".approval-request").getByRole("button", { name: "Deny", exact: true });
    if (phone) await deny.tap();
    else await deny.click();
    await waitUntil(() => decisions.length > 0);
    assert.deepEqual(decisions, [{ decision: "decline" }]);

    hold = true;
    change("a");
    await waitUntil(() => checks.length === 1);
    await page.locator("#account-transition").waitFor();
    assert.ok(await editor.isHidden());
    assert.ok(await page.locator("#workspace").evaluate((node) => node.inert));
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => {
      const form = document.getElementById("composer");
      form.requestSubmit(document.getElementById("send"));
      form.requestSubmit(document.getElementById("queue-message"));
      done();
    })));
    assert.deepEqual(deliveries, []);
    change("b");
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.deepEqual(busyOwners, [], "The next account must wait for the previous request");
    checks.shift()();
    await waitUntil(() => checks.length === 1);
    assert.ok(await editor.isHidden(), "A superseded owner check revealed the draft");
    hold = false;
    const revisited = page.waitForEvent("domcontentloaded");
    checks.shift()();
    await revisited;
    await ready();
    assert.equal(await editor.inputValue(), "");
    assert.deepEqual(await images.allTextContents(), []);
    await editor.fill("Draft belonging to B");
    await page.reload();
    await ready();
    assert.equal(await editor.inputValue(), "Draft belonging to B");

    const returning = page.waitForEvent("domcontentloaded");
    change("a");
    await returning;
    await ready();
    assert.deepEqual(deliveries, []);
    assert.equal(await editor.inputValue(), "Draft belonging to A");
    assert.deepEqual(await images.allTextContents(), ["owner-a.png"]);
    assert.equal(
      await page.locator("#attachments img").getAttribute("src"),
      `data:image/png;base64,${png.toString("base64")}`,
    );
  } finally {
    await page.close();
  }
}

async function firstEditAfterEmpty(browser) {
  const page = await browser.newPage();
  let principal = "a", peer;
  try {
    await fixture([id], (frame) => {
      peer = frame.peer;
      if (frame.method !== "web/catalogViews/owner") return false;
      peer.send(JSON.stringify({
        id: frame.id, result: { owner: principal.repeat(64), accountPrincipal: true },
      }));
      return true;
    })(page);
    const editor = page.locator("#message:not(:disabled)");
    const verified = async () => {
      await page.waitForFunction((owner) =>
        JSON.parse(sessionStorage.getItem("codex-draft-accounts"))?.active === owner &&
        !document.getElementById("workspace").inert, principal.repeat(64));
      await editor.waitFor({ state: "visible" });
    };
    const switchOwner = async (owner) => {
      principal = owner;
      const reloaded = page.waitForEvent("domcontentloaded");
      peer.send(JSON.stringify({ method: "account/updated", params: {} }));
      await reloaded;
      await verified();
    };
    await page.goto(`${origin}/?thread=${id}#token=test`);
    await editor.fill("Temporary text");
    await verified();
    await editor.fill("");
    principal = "b";
    await page.reload();
    await verified();
    await editor.pressSequentially("First edit under B");
    assert.equal(await editor.inputValue(), "First edit under B");
    await switchOwner("a");
    assert.equal(await editor.inputValue(), "");
    await switchOwner("b");
    assert.equal(await editor.inputValue(), "First edit under B");
  } finally {
    await page.close();
  }
}

async function failedLegacyBinding(browser) {
  const page = await browser.newPage();
  let principal = "a", peer;
  try {
    await page.addInitScript((id) => {
      const set = Storage.prototype.setItem;
      if (!sessionStorage.getItem("fixture-seeded")) {
        set.call(sessionStorage, "fixture-seeded", "1");
        set.call(sessionStorage, `codex-draft:${id}`, "Prior local draft");
      }
      Storage.prototype.setItem = function (key, value) {
        if (key === "codex-draft-accounts" && !sessionStorage.getItem("fixture-full")) {
          set.call(this, "fixture-full", "1");
          throw new DOMException("Fixture storage full", "QuotaExceededError");
        }
        return set.call(this, key, value);
      };
    }, id);
    await fixture([id], (frame) => {
      peer = frame.peer;
      if (frame.method !== "web/catalogViews/owner") return false;
      peer.send(JSON.stringify({
        id: frame.id, result: { owner: principal.repeat(64), accountPrincipal: true },
      }));
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${id}#token=test`);
    await page.getByRole("button", { name: "Retry account check" }).waitFor();
    principal = "b";
    await page.reload();
    const editor = page.locator("#message:not(:disabled)");
    const verified = (value) => page.waitForFunction((owner) =>
      JSON.parse(sessionStorage.getItem("codex-draft-accounts"))?.active === owner &&
      !document.getElementById("workspace").inert, value.repeat(64));
    await verified("b");
    assert.equal(await editor.inputValue(), "");
    principal = "a";
    peer.send(JSON.stringify({ method: "account/updated", params: {} }));
    await verified("a");
    await page.waitForFunction(() => document.getElementById("message").value === "Prior local draft");
    assert.equal(await editor.inputValue(), "Prior local draft");
  } finally {
    await page.close();
  }
}

async function revokedStorage(browser) {
  const page = await browser.newPage();
  let peer, principal = "a";
  try {
    await fixture([id], (frame) => {
      peer = frame.peer;
      if (frame.method !== "web/catalogViews/owner") return false;
      peer.send(JSON.stringify({
        id: frame.id,
        result: principal && { owner: principal.repeat(64), accountPrincipal: true },
      }));
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${id}#token=test`);
    const editor = page.locator("#message");
    await editor.fill("Previously saved draft");
    await page.waitForFunction(() => Boolean(sessionStorage.getItem("codex-draft-accounts")));
    await page.evaluate(() => {
      for (const name of ["getItem", "setItem", "removeItem"]) {
        Storage.prototype[name] = () => {
          throw new DOMException("Storage disabled", "SecurityError");
        };
      }
    });
    await editor.fill("Unsaved in this tab");
    peer.close();
    await page.waitForFunction(() => document.getElementById("connection").dataset.state !== "connected");
    await page.waitForFunction(() =>
      document.getElementById("connection").dataset.state === "connected" &&
      !document.getElementById("workspace").inert);
    assert.equal(await editor.inputValue(), "Unsaved in this tab");
    for (const next of [null, "b"]) {
      principal = next;
      peer.send(JSON.stringify({ method: "account/updated", params: {} }));
      const retry = page.getByRole("button", { name: "Retry account check" });
      await retry.waitFor();
      assert.ok(await editor.isHidden());
      principal = "a";
      await retry.click();
      await editor.waitFor();
      assert.equal(await editor.inputValue(), "Unsaved in this tab");
    }
  } finally {
    await page.close();
  }
}

if (require.main === module)
  (async () => {
    const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
    try {
      await run(browser, false);
      await run(browser, true);
      await firstEditAfterEmpty(browser);
      await failedLegacyBinding(browser);
      await revokedStorage(browser);
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
