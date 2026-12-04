const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const parent = "00000000-0000-4000-8000-000000000001";
const side = "00000000-0000-4000-8000-000000000002";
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
  try {
    let nextRequest;
    const next = (method) =>
      new Promise((resolve) => {
        nextRequest = { method, resolve };
      });
    await fixture([parent], ({ method, params, peer, id }) => {
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      if (nextRequest?.method === method) {
        nextRequest.resolve({
          method,
          params,
          reply,
          fail() {
            peer.send(
              JSON.stringify({
                id,
                error: { code: -32000, message: "Request rejected" },
              }),
            );
          },
        });
        nextRequest = null;
      } else if (method === "collaborationMode/list")
        reply({ data: [{ mode: "plan", model: "sample-model" }] });
      else if (
        (method === "thread/read" || method === "thread/resume") &&
        params.threadId === side
      )
        reply({
          thread: {
            id: side,
            cwd: "/project",
            name: "Side notes",
            canAcceptDirectInput: true,
            status: { type: "idle" },
            attachedToThreadId: parent,
          },
          initialTurnsPage: { data: [], nextCursor: null },
        });
      else return false;
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${parent}#token=test`);
    const field = page.locator("#message");
    const names = page.locator("#attachments .attachment-name");
    const expectText = (text) =>
      page.waitForFunction(
        (value) => document.querySelector("#message").value === value,
        text,
        { timeout: 3000 },
      );
    const attach = async (name) => {
      await page
        .locator("#image-files")
        .setInputFiles({ name, mimeType: "image/png", buffer: png });
      await page
        .getByRole("button", { name: `Remove ${name}`, exact: true })
        .waitFor();
      await page.waitForFunction(
        (file) =>
          [...document.querySelectorAll("#attachments .attachment-name")].some(
            (n) => n.textContent === file,
          ),
        name,
      );
    };
    const command = async (text, method) => {
      await field.fill(text);
      const capture = next(method);
      await field.press("Control+Enter");
      return capture;
    };
    for (const name of ["plan", "review"]) {
      await attach(`${name}.png`);
      const question = `Sketch the ${name}`;
      const call = await command(
        `/${name} ${question}`,
        name === "plan" ? "turn/start" : "review/start",
      );
      assert.equal(call.params.threadId, parent);
      if (name === "plan")
        assert.deepEqual(
          call.params.input.map((part) => part.text),
          [question],
        );
      else
        assert.deepEqual(call.params.target, {
          type: "custom",
          instructions: question,
        });
      await field.pressSequentially("Next request");
      call.reply({});
      await page.waitForFunction(
        () => !document.querySelector("#send").disabled,
      );
      assert.equal(
        await field.inputValue(),
        "Next request",
        `An accepted /${name} must not remain in the follow-up`,
      );
      assert.deepEqual(await names.allTextContents(), [`${name}.png`]);
      await page
        .getByRole("button", { name: `Remove ${name}.png`, exact: true })
        .click();
    }
    for (const name of ["side", "btw"]) {
      await attach(`${name}.png`);
      const question = name === "side" ? "Inspect separately" : "";
      const open = await command(
        question ? `/${name} ${question}` : `/${name}`,
        "web/sideConversation/open",
      );
      await field.pressSequentially("Parent follow-up");
      const capture = next("turn/start");
      open.reply({ threadId: side, storage: "attached" });
      const call = await capture;
      assert.equal(call.params.threadId, side);
      assert.deepEqual(
        call.params.input.map((part) => part.type),
        question ? ["text", "image"] : ["image"],
      );
      if (question) assert.equal(call.params.input[0].text, question);
      await field.fill("Side follow-up");
      call.reply({});
      await expectText("Side follow-up");
      await page.locator("#return-main").click();
      await expectText("Parent follow-up");
      assert.deepEqual(await names.allTextContents(), []);
    }
    const review = await command("/review Need checks", "review/start");
    await field.pressSequentially("New thought");
    review.fail();
    await expectText("/review Need checks\n\nNew thought");
    await field.fill("/skills");
    await field.press("Control+Enter");
    await expectText("$");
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
