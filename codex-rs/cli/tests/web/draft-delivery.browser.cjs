const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const idle = "00000000-0000-4000-8000-000000000001";
const working = "00000000-0000-4000-8000-000000000002";
const side = "00000000-0000-4000-8000-000000000003";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEBoAAAAASUVORK5CYII=",
  "base64",
);

async function verify(browser, mobile) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 320 : 1280, height: 760 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  const requests = [];
  let socket;
  let disconnectSkills = false;
  try {
    await fixture([idle, working], ({ peer, id, method, params }) => {
      socket = peer;
      if (method === "skills/list" && disconnectSkills) {
        disconnectSkills = false;
        peer.close({ code: 1001 });
      } else if (method === "web/sideConversation/open") {
        peer.send(
          JSON.stringify({
            id,
            result: { threadId: side, storage: "temporary" },
          }),
        );
      } else if (method === "thread/resume" && params.threadId === side) {
        peer.send(
          JSON.stringify({
            id,
            result: {
              thread: {
                id: side,
                name: "Side note",
                cwd: "/project",
                ephemeral: true,
                forkedFromId: idle,
                status: { type: "idle" },
              },
              initialTurnsPage: { data: [], nextCursor: null },
            },
          }),
        );
      } else if (method === "thread/resume" && params.threadId === working) {
        peer.send(
          JSON.stringify({
            id,
            result: {
              thread: {
                id: working,
                name: "Fixture 1",
                cwd: "/project",
                status: { type: "active", activeFlags: [] },
              },
              initialTurnsPage: {
                data: [{ id: "active", status: "inProgress", items: [] }],
                nextCursor: null,
              },
            },
          }),
        );
      } else if (
        ["turn/start", "turn/steer", "thread/queue/add"].includes(method)
      ) {
        requests.push({
          method,
          params,
          disconnect: () => peer.close({ code: 1001 }),
          reply(body) {
            peer.send(JSON.stringify({ id, ...body }));
          },
        });
      } else return false;
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${idle}#token=test`);
    const field = page.locator("#message");
    const names = page.locator("#attachments .attachment-name");
    const attach = async (name) => {
      await page
        .locator("#image-files")
        .setInputFiles({ name, mimeType: "image/png", buffer: png });
      await page.waitForFunction(
        (name) =>
          Array.from(
            document.querySelectorAll("#attachments .attachment-name"),
          ).some((node) => node.textContent === name),
        name,
      );
    };
    const select = async (id) => {
      if (mobile) await page.locator("#back").click();
      await page.locator(`.session-row[data-thread-id="${id}"]`).click();
      await page
        .locator("#conversation-title")
        .getByText(id === idle ? "Fixture 0" : "Fixture 1", { exact: true })
        .waitFor();
    };
    const waitText = (value) =>
      page.waitForFunction(
        (expected) => document.querySelector("#message").value === expected,
        value,
        { timeout: 2500 },
      );
    const submit = async (selector, method, id, text, imageCount) => {
      const index = requests.length;
      await page.locator(selector).click();
      await page.waitForFunction(
        () => document.querySelector("#send").disabled,
      );
      assert.equal(requests.length, index + 1);
      const entry = requests[index];
      assert.equal(entry.method, method);
      assert.equal(entry.params.threadId, id);
      assert.deepEqual(
        entry.params.input.map((part) => part.type),
        ["text", ...Array(imageCount).fill("image")],
      );
      assert.equal(entry.params.input[0].text, text);
      return entry;
    };
    await field.fill("First prompt");
    await attach("first.png");
    const sent = await submit("#send", "turn/start", idle, "First prompt", 1);
    await field.focus();
    await field.pressSequentially("Follow-up");
    await attach("discard.png");
    await page
      .getByRole("button", { name: "Remove discard.png", exact: true })
      .click();
    await attach("second.png");
    sent.reply({ result: {} });
    await page.waitForFunction(() => !document.querySelector("#send").disabled);
    assert.equal(
      await field.inputValue(),
      "Follow-up",
      "An accepted prompt must not be included in the next draft",
    );
    assert.deepEqual(await names.allTextContents(), ["second.png"]);
    const next = await submit("#send", "turn/start", idle, "Follow-up", 1);
    next.reply({ result: {} });
    await waitText("");
    await select(working);
    await field.fill("Queue this");
    await attach("queue.png");
    const queued = await submit(
      "#queue-message",
      "thread/queue/add",
      working,
      "Queue this",
      1,
    );
    await field.focus();
    await field.pressSequentially("New idea");
    await attach("new.png");
    await select(idle);
    await field.fill("Other session");
    queued.reply({ error: { code: -32000, message: "Queue is full" } });
    await page.locator("#notice").waitFor();
    assert.equal(await field.inputValue(), "Other session");
    await select(working);
    await waitText("Queue this\n\nNew idea");
    assert.deepEqual(await names.allTextContents(), ["queue.png", "new.png"]);
    const retry = await submit(
      "#queue-message",
      "thread/queue/add",
      working,
      "Queue this\n\nNew idea",
      2,
    );
    retry.reply({ result: {} });
    await waitText("");
    await field.fill("Check it");
    await attach("check.png");
    await submit("#send", "turn/steer", working, "Check it", 1);
    await field.fill("Keep editing");
    await page.reload();
    await waitText("Keep editing");
    const recovery = page.locator("#side-draft-recovery");
    if (mobile) {
      await page.goto(`${origin}/?view=session&thread=${working}#token=test`);
      await recovery.waitFor();
      const notice = page.locator("#notice");
      const position = () =>
        notice.evaluate((node) => getComputedStyle(node).position);
      await page.locator("#image-files").setInputFiles({
        name: "large.bin",
        mimeType: "application/octet-stream",
        buffer: Buffer.alloc(12 * 1024 * 1024),
      });
      await notice.waitFor();
      assert.equal(await position(), "static");
      const notify = (method) =>
        socket.send(JSON.stringify({ method, params: { threadId: working } }));
      notify("thread/archived");
      await page
        .getByRole("heading", { name: "Session unavailable", exact: true })
        .waitFor();
      await notice.waitFor();
      assert.equal(await position(), "fixed");
      notify("thread/unarchived");
      await recovery.waitFor();
      assert.equal(await position(), "static");
      await page.goto(`${origin}/?thread=${working}#token=test`);
      await waitText("Keep editing");
    }
    await recovery.locator("summary").click();
    assert.match(await recovery.innerText(), /Reattach check.png/);
    assert.equal(requests.length, 5, "Reload must never resend a message");
    await select(idle);
    await recovery.waitFor({ state: "hidden" });
    await select(working);
    await recovery.getByRole("button", { name: "Add to draft" }).click();
    await waitText("Keep editing\n\nCheck it");
    await recovery.waitFor({ state: "hidden" });
    assert.equal(requests.length, 5);
    await field.fill("Under review");
    await attach("original.png");
    const interrupted = await submit(
      "#queue-message",
      "thread/queue/add",
      working,
      "Under review",
      1,
    );
    await field.fill("Fresh text");
    interrupted.disconnect();
    await recovery.waitFor();
    if (!(await recovery.evaluate((element) => element.open)))
      await recovery.locator("summary").click();
    await recovery.getByRole("button", { name: "Add to draft" }).click();
    await waitText("Fresh text\n\nUnder review");
    assert.deepEqual(await names.allTextContents(), ["original.png"]);
    assert.equal(requests.length, 6);
    await select(idle);
    await page.locator("#side-conversations").click();
    await page.locator("#new-side").click();
    await page.waitForFunction(
      (id) => new URLSearchParams(location.search).get("side") === id,
      side,
    );
    await field.fill("Private question");
    await attach("side.png");
    await submit("#send", "turn/start", side, "Private question", 1);
    await page.goto(`${origin}/?thread=${idle}#token=test`);
    await recovery.locator("summary").click();
    assert.match(await recovery.innerText(), /Reattach side.png/);
    await recovery.getByRole("button", { name: "Use in side chat" }).click();
    await waitText("Private question");
    assert.equal(requests.length, 7);
    await field.fill("Review $project before proceeding.");
    disconnectSkills = true;
    await page.locator("#send").click();
    await recovery.waitFor();
    if (!(await recovery.evaluate((element) => element.open)))
      await recovery.locator("summary").click();
    await recovery
      .getByText("Review $project before proceeding.", { exact: true })
      .waitFor();
    assert.equal(
      requests.length,
      7,
      "The disconnected skills lookup must not send to either conversation",
    );
    await recovery
      .getByRole("button", { name: "Dismiss", exact: true })
      .click();
    await page.goto(`${origin}/?thread=${idle}#token=test`);
    await page
      .locator("#conversation-title")
      .getByText("Fixture 0", { exact: true })
      .waitFor();
    await field.fill("Saved before quota");
    await attach("keep.png");
    await page.evaluate(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === "codex-pending-side-drafts")
          throw new DOMException("Storage full", "QuotaExceededError");
        return write.call(this, key, value);
      };
    });
    const limited = await submit(
      "#send",
      "turn/start",
      idle,
      "Saved before quota",
      1,
    );
    assert.equal(
      await page.evaluate(
        (id) => sessionStorage.getItem(`codex-draft:${id}`),
        idle,
      ),
      "Saved before quota",
    );
    await waitText("Saved before quota");
    assert.equal(await field.evaluate((element) => element.readOnly), true);
    assert.match(await page.locator("#composer-status").innerText(), /Sending/);
    await field.focus();
    await field.press("End");
    await field.pressSequentially("Next prompt");
    await waitText("Saved before quota");
    limited.reply({ error: { code: -32000, message: "Try again" } });
    await page.waitForFunction(
      () => !document.querySelector("#message").readOnly,
    );
    assert.equal(await field.inputValue(), "Saved before quota");
    assert.deepEqual(await names.allTextContents(), ["keep.png"]);
    await field.fill("Changed after rejection");
    const confirmed = await submit(
      "#send",
      "turn/start",
      idle,
      "Changed after rejection",
      1,
    );
    confirmed.reply({ result: {} });
    await waitText("");
    await names.waitFor({ state: "hidden" });
    await field.fill("Keep through disconnect");
    const lost = await submit(
      "#send",
      "turn/start",
      idle,
      "Keep through disconnect",
      0,
    );
    lost.disconnect();
    await page.waitForFunction(
      () => !document.querySelector("#message").readOnly,
    );
    assert.equal(await field.inputValue(), "Keep through disconnect");
    assert.equal(
      await recovery.isVisible(),
      false,
      "The original remains in the composer for an explicit retry",
    );
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = process.argv.includes("--webkit")
    ? await webkit.launch()
    : await chromium.launch({
        executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
      });
  try {
    for (const mobile of [false, true]) await verify(browser, mobile);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
