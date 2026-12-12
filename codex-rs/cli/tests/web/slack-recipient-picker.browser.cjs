const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const thread = "00000000-0000-4000-8000-000000000087";
const message = "Read the draft.\nKeep the original spacing.";
const command = { type: "commandExecution", id: "report", command: "show-report", cwd: "/project",
  status: "inProgress", startedAtMs: 10, aggregatedOutput: "Report section\n" };
const saved = ["@Rowan", "Gallery Team", "#notes"];
const sendReply = (q, result) => q.peer.send(JSON.stringify({ id: q.id, result }));

async function setup(browser, mobile, { active = false, storageFull = false, recipients = saved } = {}) {
  const page = await browser.newPage({ viewport: { width: mobile ? 320 : 1360, height: 820 },
    isMobile: mobile, hasTouch: mobile });
  page.setDefaultTimeout(10000);
  const server = { owner: "a".repeat(64), principal: true, mode: "hold", connections: 0, writes: [], errors: [] };
  page.on("pageerror", error => server.errors.push(error.message));
  if (storageFull) await page.addInitScript(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "codex-web-unconfirmed-slack") throw new DOMException("Storage is full", "QuotaExceededError");
      return set.call(this, key, value);
    };
  });
  await fixture([thread], q => {
    if (q.method === "initialize") {
      server.peer = q.peer;
      server.connections++;
      server.onConnect?.();
    }
    if (q.method === "web/catalogViews/owner") {
      sendReply(q, { owner: server.owner, accountPrincipal: server.principal });
    } else if (q.method === "web/preferences/get") {
      sendReply(q, { colorScheme: "light", palette: "github", slackRecipients: recipients });
    } else if (q.method === "thread/resume" || q.method === "thread/read") {
      sendReply(q, { thread: { id: thread, name: "Gallery", cwd: "/project", canAcceptDirectInput: true,
        status: { type: active ? "active" : "idle" } }, initialTurnsPage: { nextCursor: null, data: [{
          id: "first", status: active ? "inProgress" : "completed", items: [
            { type: "userMessage", id: "prompt", content: [{ type: "text", text: message }] },
            ...(active ? [command] : []),
          ],
        }] } });
    } else if (q.method === "turn/start" || q.method === "thread/queue/add") {
      const text = q.params.input[0].text;
      server.writes.push({ id: q.params.clientUserMessageId, method: q.method,
        destinationLine: text.split("\n", 1)[0], message: text.slice(text.indexOf("\n\n") + 2) });
      if (server.mode === "hold") server.held = q;
      else if (server.mode === "reject" || server.mode === "side-disconnect") q.peer.send(JSON.stringify({
        id: q.id, error: server.mode === "reject" ? { code: -32602, message: "Request rejected" } :
          { code: -32000, message: "The temporary side conversation disconnected." },
      }));
      else sendReply(q, {});
    } else return false;
    return true;
  })(page);
  await page.goto(origin + "/?thread=" + thread + "#token=fixture");
  await page.locator("#message:enabled").waitFor();
  const pop = page.getByRole("dialog", { name: "Send to Slack" });
  const field = pop.getByRole("textbox", { name: "Recipient" }), submit = page.locator("#slack-share-submit");
  const status = page.locator("#slack-share-status"), reviewed = page.locator("#slack-share-reviewed");
  const prompt = page.getByRole("button", { name: "Send prompt to Slack" });
  const press = locator => mobile ? locator.tap() : locator.click();
  async function open(trigger = prompt, keyboard = false) {
    if (keyboard) await trigger.press("Enter");
    else await press(trigger);
    await pop.waitFor();
    await page.waitForFunction(() => document.querySelector("#slack-share-status").textContent !== "Checking conversation…");
  }
  const closed = () => pop.waitFor({ state: "hidden" });
  return { page, server, pop, field, submit, status, reviewed, prompt, press, open, closed };
}

async function interactions(browser, mobile) {
  const { page, server, pop, field, submit, status, reviewed, prompt, press, open, closed } = await setup(browser, mobile);
  try {
    await page.evaluate(() => { document.documentElement.dir = "rtl"; });
    await open(prompt, true);
    const choices = pop.getByRole("group", { name: "Saved recipients" }).getByRole("button");
    assert(await choices.first().evaluate(e => document.activeElement === e));
    assert.deepEqual(await choices.allTextContents(), saved);
    await page.keyboard.press("ArrowDown");
    assert(await choices.nth(1).evaluate(e => document.activeElement === e));
    assert.equal(await field.inputValue(), "");
    await page.keyboard.press("Space");
    assert(await submit.evaluate(e => document.activeElement === e));
    assert.equal(await choices.nth(1).getAttribute("aria-pressed"), "true");
    assert.equal(await field.inputValue(), "Gallery Team");
    const { rect, controls, overflow, width } = await pop.evaluate(el => ({
      rect: el.getBoundingClientRect().toJSON(), controls: [...el.querySelectorAll("button:not([hidden]),input,select")]
        .map(node => node.getBoundingClientRect().height),
      overflow: el.scrollWidth - el.clientWidth, width: innerWidth,
    }));
    assert(rect.left >= 0 && rect.right <= width && rect.top >= 0 && rect.bottom <= 820);
    assert.equal(overflow, 0);
    if (mobile) assert(controls.every(height => height >= 44));
    await field.press("Escape");
    await closed();
    assert(await prompt.evaluate(el => el === document.activeElement));
    assert.equal(server.writes.length, 0);
    await open();
    await field.evaluate(el => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "two\nlines");
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
    assert.equal(await field.getAttribute("aria-invalid"), "true");
    assert(await submit.isDisabled());
    await field.fill("  Gate  Crew  ");
    await field.press("Enter");
    assert(await submit.evaluate(el => el === document.activeElement));
    assert.equal(server.writes.length, 0);
    server.mode = "reject";
    await submit.press("Enter");
    await status.filter({ hasText: "Request rejected" }).waitFor();
    assert.equal(await submit.textContent(), "Retry request");
    assert.deepEqual(server.writes.map(({ method, destinationLine, message: snapshot }) => [method, destinationLine, snapshot]),
      [["turn/start", 'Send to "Gate  Crew" on Slack.', message]]);
    server.mode = "side-disconnect";
    await press(submit);
    await status.filter({ hasText: "Delivery unconfirmed" }).waitFor();
    assert(await submit.isDisabled());
    assert(await reviewed.isVisible());
    assert.equal(server.writes[0].id, server.writes[1].id);
    await press(reviewed);
    assert.equal(await submit.textContent(), "Request again");
    await status.filter({ hasText: "duplicate" }).waitFor();
    assert.equal(server.writes.length, 2);
    server.mode = "ack";
    await press(submit);
    await closed();
    assert.equal(server.writes.length, 3);
    assert.equal(new Set(server.writes.map(w => w.id)).size, 1);
    await page.locator("#row-feedback").filter({ hasText: "delivery requested" }).waitFor();
    await open();
    assert.equal(await field.inputValue(), "");
    assert.equal(await status.textContent(), "");
    assert.deepEqual(server.errors, []);
  } finally { await page.close(); }
}

async function disconnectedOwner(browser, mobile, boundary) {
  const downgrade = boundary === "provider";
  const { page, server, pop, field, submit, status, reviewed, press, open, closed } = await setup(browser, mobile,
    { storageFull: downgrade && mobile });
  try {
    const destination = "#private-review";
    await page.locator("#message").fill("An existing draft");
    await open();
    await field.fill(destination);
    await press(submit);
    await status.filter({ hasText: "Requesting delivery" }).waitFor();
    assert.equal(server.writes.length, 1);
    const ledger = await page.evaluate(() => JSON.stringify(history.state?.["codex-web-unconfirmed-slack"] ??
      JSON.parse(sessionStorage.getItem("codex-web-unconfirmed-slack"))));
    assert(!ledger.includes(destination) && !ledger.includes(message) && !ledger.includes(thread));
    assert.equal(JSON.parse(ledger).length, 1);
    const original = await page.evaluate(() => performance.timeOrigin);
    const nextConnection = new Promise(resolve => { server.onConnect = resolve; });
    const disconnected = page.waitForFunction(() => document.querySelector("#connection").dataset.state !== "connected");
    if (downgrade) server.principal = false;
    if (boundary === "different") server.owner = "b".repeat(64);
    server.peer.close({ code: 1001, reason: "Acknowledgement lost after recording request" });
    await disconnected;
    await nextConnection;
    if (boundary !== "same") await page.waitForFunction(start => performance.timeOrigin !== start, original);
    await closed();
    await page.waitForFunction(() => document.querySelector("#connection").dataset.state === "connected");
    await page.locator("#message:enabled").waitFor();
    assert(server.connections >= 2);
    assert.equal(await page.evaluate(() => performance.timeOrigin) !== original, boundary !== "same");
    await open();
    const uncertain = boundary !== "different";
    assert.equal(await field.inputValue(), boundary === "same" ? destination : "");
    assert.equal(await reviewed.isVisible(), uncertain);
    assert.equal(await pop.innerText().then(text => text.includes(destination)), false);
    if (uncertain) {
      await status.filter({ hasText: "Delivery unconfirmed" }).waitFor();
      assert(await submit.isDisabled());
      assert.equal(await field.isDisabled(), downgrade);
      await submit.dispatchEvent("click");
      assert.equal(server.writes.length, 1);
      await press(reviewed);
      await field.fill(destination);
      assert.equal(await submit.textContent(), "Request again");
      assert.equal(server.writes.length, 1);
      server.mode = "ack";
      await press(submit);
      await closed();
      assert.equal(server.writes.length, 2);
      if (!downgrade) assert.equal(server.writes[0].id, server.writes[1].id);
    } else {
      assert.equal(await status.textContent(), "");
      await field.fill("#new-review");
      assert(await submit.isEnabled());
      await press(pop.getByRole("button", { name: "Cancel" }));
      await closed();
      assert.equal(server.writes.length, 1);
    }
    assert.deepEqual(server.errors, []);
  } finally { await page.close(); }
}

async function savedChoices(browser, mobile, recipients) {
  const { page, server, pop, field, submit, open, closed } = await setup(browser, mobile, { recipients });
  try {
    await open();
    const list = pop.getByRole("group", { name: "Saved recipients" });
    const choices = list.getByRole("button");
    if (!recipients.length) {
      assert(await list.isHidden());
      assert(await field.evaluate(el => el === document.activeElement));
      assert(await submit.isDisabled());
      return;
    }
    assert.deepEqual(await choices.evaluateAll(nodes => nodes.map(n => n.value)), recipients);
    assert(await choices.first().evaluate(el => el === document.activeElement));
    assert(await submit.isDisabled());
    if (recipients.length > 1) {
      assert(await choices.first().evaluate(el => el.parentElement.scrollHeight > el.parentElement.clientHeight));
      await page.keyboard.press("End");
      assert(await choices.last().evaluate(el => el === document.activeElement));
      assert.equal(await field.inputValue(), "");
      await page.keyboard.press("Tab");
      assert(await field.evaluate(el => el === document.activeElement));
      await page.keyboard.press("Shift+Tab");
      assert(await choices.last().evaluate(el => el === document.activeElement));
    }
    await page.keyboard.press("Enter");
    assert.equal(await field.inputValue(), recipients.at(-1));
    assert(await submit.evaluate(el => el === document.activeElement));
    assert.equal(server.writes.length, 0);
    server.mode = "ack";
    await page.keyboard.press("Space");
    await closed();
    assert.equal(server.writes.length, 1);
    assert.equal(server.writes[0].destinationLine, `Send to ${JSON.stringify(recipients.at(-1))} on Slack.`);
  } finally { await page.close(); }
}

async function remountedCommand(browser, mobile) {
  const { page, server, pop, field, submit, status, press, open, closed } = await setup(browser, mobile, { active: true });
  const action = page.getByRole("button", { name: "Send command output to Slack" });
  const row = page.locator('#messages [data-item-id="report"]');
  async function reveal() {
    await row.waitFor({ state: "attached" });
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const parents = row.locator("xpath=ancestor::details");
    for (const parent of await parents.all()) {
      if (!(await parent.evaluate(el => el.open))) await press(parent.locator(":scope > summary"));
    }
    if (!(await row.evaluate(el => el.open))) await press(row.locator(":scope > summary"));
    await row.locator(".command-output").waitFor();
  }
  try {
    await reveal();
    await open(action);
    await field.fill("#notes");
    await press(submit);
    await status.filter({ hasText: "Requesting delivery" }).waitFor();
    const old = await action.elementHandle();
    server.peer.send(JSON.stringify({ method: "item/completed", params: { threadId: thread, turnId: "first",
      item: { ...command, exitCode: 0, status: "completed" } } }));
    await page.waitForFunction(button => !button.isConnected, old);
    await closed();
    await reveal();
    await open(action);
    assert.equal(await field.inputValue(), "#notes");
    assert(await field.isDisabled());
    assert.equal(await submit.getAttribute("aria-disabled"), "true");
    await submit.dispatchEvent("click");
    assert.equal(server.writes.length, 1);
    assert.equal(server.writes[0].method, "thread/queue/add");
    assert.equal(server.writes[0].message, command.aggregatedOutput);
    sendReply(server.held, {});
    await closed();
    await page.locator("#row-feedback").filter({ hasText: "request queued" }).waitFor();
    assert.deepEqual(server.errors, []);
  } finally { await page.close(); }
}

(async function main() {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const mobile of [false, true]) {
      await interactions(browser, mobile);
      for (const names of [[], ["李  明"], [...Array.from({ length: 25 }, (_, i) => "#room-" + i), "Amé", "Ame\u0301"]])
        await savedChoices(browser, mobile, names);
      console.log(mobile ? "320px" : "1360px", "recipient, keyboard, RTL placement, rejection and deliberate retry passed");
      for (const boundary of ["same", "different", "provider"]) await disconnectedOwner(browser, mobile, boundary);
      console.log(mobile ? "320px" : "1360px", "same account, new account and provider-only reconnect passed");
      await remountedCommand(browser, mobile);
      console.log(mobile ? "320px" : "1360px", "command remount during a pending request passed");
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
