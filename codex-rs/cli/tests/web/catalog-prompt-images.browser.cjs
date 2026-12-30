const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1280, height: 800 },
    hasTouch: touch,
    isMobile: touch,
  });
  const filename = "Field notes, 春.docx";
  const file = "Attached file " + JSON.stringify("/workspace/attachments/prompt-" + "a".repeat(64) + "/" + filename);
  const inputs = [
    [{ type: "image" }],
    [
      { type: "text", text: "  " },
      { type: "image", imageRef: "deferred" },
      { type: "localImage", path: "/project/chart.png" },
    ],
    [{ type: "image" }, { type: "text", text: "1 image attached" }],
    [{ type: "audio" }, { type: "localAudio", path: "/project/bird.wav" }],
    [{ type: "image" }, { type: "audio", fileId: "recording" }],
    [],
    [{ type: "text", text: file }],
    [{ type: "text", text: file }],
  ];
  const ids = inputs.map((_, i) => `00000000-0000-4000-8000-00000000000${i}`);
  const actions = [];
  const activate = (node) => (touch ? node.tap() : node.click());
  const entry = (i) => page.locator(`#session-entry-${ids[i]}`);
  const field = page.locator("#catalog-preview-prompt");
  try {
    await fixture(ids, ({ method, params, id, peer }) => {
      let result;
      if (method === "thread/list" && !params.sourceKinds?.length && !params.sectionId) {
        result = { data: ids.map((id, i) => ({
          id, updatedAt: ids.length - i, cwd: "/project", status: { type: "idle" },
          name: i === 6 ? null : `Fixture ${i}`, historyMode: "paginated", preview: i >= 6 ? file : "",
        })) };
      } else if (method === "thread/turns/list") {
        result = { data: [{ id: "turn", status: "completed", items: [] }] };
      } else if (method === "thread/items/list") {
        const content = inputs[ids.indexOf(params.threadId)];
        result = {
          data: [
            { item: { type: "agentMessage", id: "a", text: "Saved reply" } },
            { item: { type: "userMessage", id: "u", content } },
          ],
        };
      } else {
        if (
          ["thread/resume", "turn/start", "thread/readState/update"].includes(
            method,
          )
        )
          actions.push(method);
        return false;
      }
      peer.send(
        JSON.stringify({ id, result: { ...result, nextCursor: null } }),
      );
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const captions = [
      "1 image attached",
      "2 images attached",
      "1 image attached",
      "2 audio recordings attached",
      "1 image and 1 audio recording attached",
    ];
    for (const [i, caption] of captions.entries()) {
      const summary = entry(i).locator(".snippet-line.user bdi");
      await summary.getByText(caption, { exact: true }).waitFor();
      assert.equal(
        await summary.evaluate((el) =>
          el.classList.contains("prompt-attachment-caption"),
        ),
        i !== 2 && i < captions.length,
      );
    }
    await entry(captions.length).getByText("Saved reply", { exact: true }).waitFor();
    assert.equal(await entry(captions.length).locator(".snippet-line.user").count(), 0);
    await entry(6).getByText("Saved reply", { exact: true }).waitFor();
    assert.equal(await entry(6).locator(".row-title").innerText(), filename);
    assert.equal(await entry(6).locator(".snippet-line.user").count(), 0);
    await entry(7).locator(".snippet-line.user bdi").getByText(filename, { exact: true }).waitFor();
    const query = page.locator("#query");
    await query.fill("/attachments/prompt-");
    await entry(6).locator(".snippet-line.user mark").getByText("/attachments/prompt-", { exact: true }).waitFor();
    await query.fill("");
    for (const [i, caption] of [
      ...captions,
      "No prompt text in the latest turn.",
    ].entries()) {
      if (touch) {
        await activate(entry(i).locator(".row-more"));
        await activate(
          page.getByRole("menuitem", { name: "Preview session", exact: true }),
        );
      } else {
        await entry(i).locator(".session-row").press("p");
      }
      await field.getByText(caption, { exact: true }).waitFor();
      assert.equal(
        await field.evaluate((el) =>
          el.classList.contains("prompt-attachment-caption"),
        ),
        i !== 2 && i < captions.length,
      );
      assert(await page.locator("#catalog-preview-prompt-read").isHidden());
      await activate(page.locator("#catalog-preview-close"));
    }
    await query.fill(captions[3]);
    await entry(0).waitFor({ state: "detached" });
    assert.equal(
      await entry(3).locator(".snippet-line.user mark").innerText(),
      captions[3],
    );
    await query.fill("");
    if (touch) await activate(page.locator("#switch-session"));
    else await page.keyboard.press("Control+k");
    await page.locator("#navigator-search").fill(captions[3]);
    const option = page.locator(
      `.navigator-option[data-color-session="${ids[3]}"]`,
    );
    await option.getByText("Latest prompt", { exact: false }).waitFor();
    assert.equal(await option.locator("mark").last().innerText(), captions[3]);
    assert.deepEqual(actions, []);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) await verify(browser, touch);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
