const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { mockPreferences } = require("./preferences.browser.cjs");

async function assertReadableInRtl(field, message) {
  const positions = await field.evaluate((counter) => {
    const previous = document.documentElement.dir;
    document.documentElement.dir = "rtl";
    try {
      const text = counter.firstChild;
      return [0, text.length - 1].map((index) => {
        const range = new Range();
        range.setStart(text, index);
        range.setEnd(text, index + 1);
        return range.getBoundingClientRect().x;
      });
    } finally {
      document.documentElement.dir = previous;
    }
  });
  assert(positions[0] < positions[1], message);
}

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1280, height: 768 },
    isMobile: phone,
    hasTouch: phone,
    locale: "en-US",
    timezoneId: "America/Los_Angeles",
  });
  try {
    page.setDefaultTimeout(5000);
    await page.clock.setFixedTime(new Date("2026-03-02T18:00:00Z"));
    const ids = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
    const reads = [],
      actions = [], detailReads = [];
    const unsent = "A draft line\n\n" + "تقرير طويل ".repeat(30) + " آخر سطر";
    const filenames = ["مراجعة.png", "比較 🪵.jpg"];
    await page.addInitScript(({ id, unsent, filenames }) => {
      sessionStorage.setItem(`codex-draft:${id}`, unsent);
      sessionStorage.setItem(`codex-attachments:${id}`, JSON.stringify(
        filenames.map((name, i) => ({ id: String(i), name, part: { type: "image" }, body: true })),
      ));
      const read = Storage.prototype.getItem;
      window.previewBodyReads = 0;
      Storage.prototype.getItem = function (key) {
        if (key.startsWith("codex-attachment-body:")) window.previewBodyReads++;
        return read.call(this, key);
      };
    }, { id: ids[0], unsent, filenames });
    const prompts = [
      "First question…",
      "界".repeat(240),
      "q".repeat(238) + "👩🏽‍💻 continues",
    ];
    const replies = [
      "First result",
      "Second result\n\nAnother paragraph",
      "Details ".repeat(60),
    ];
    const branches = ["feature/review-east", `feature/${"review/".repeat(9)}west`, "HEAD"];
    const parent = "/work/" + "archived-projects/".repeat(8);
    const directories = [parent + "north/studio", parent + "south/studio", "/kit"];
    const statuses = [{ type: "idle" }, { type: "active", activeFlags: ["waitingOnApproval"] }, { type: "notLoaded" }];
    const threads = ids.map((id, i) => ({
      id,
      name: "Similar report",
      cwd: directories[i],
      gitInfo: { branch: branches[i] },
      status: statuses[i],
      recencyAt: i === 0 ? Date.parse("2025-11-15T01:07:27Z") / 1000 : undefined,
      updatedAt: i === 2 ? undefined : Date.parse("2025-11-14T20:15:00Z") / 1000,
      historyMode: "paginated",
      canAcceptDirectInput: true,
    }));
    const preferences = mockPreferences();
    preferences.replaceOnDisk({
      ...preferences.current,
      desktopFontSizes: { prompt: 24, reply: 16 },
      mobileFontSizes: { prompt: 16, reply: 24 },
    });
    let deliverFirst, peer, readDetail = false, holdDetail, deliverDetail;
    await fixture(ids, (request) => {
      if (preferences.handle(request)) return true;
      const { method, params, id } = request;
      peer = request.peer;
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      const i = ids.indexOf(params?.threadId);
      if (method === "initialize") {
        send({ userAgent: phone ? "test/0.178.0" : "test/0.177.4" });
      } else if (method === "thread/list") {
        const data =
          params.sectionId || params.sourceKinds?.length ? [] : threads;
        const readStates = Object.fromEntries(
          data.map((t) => [
            t.id,
            {
              revision: t.id,
              firstUnread: { type: "turn", turnId: t.id },
            },
          ]),
        );
        send({ data, readStates, nextCursor: null });
      } else if (method === "thread/turns/list") {
        reads.push([method, i]);
        send({
          data: [{ id: ids[i], status: "completed", items: [] }],
          nextCursor: null,
        });
      } else if (method === "thread/items/list") {
        assert.equal(params.webCatalogPreview, true);
        assert.equal(params.deferImages, phone ? true : undefined);
        (readDetail ? detailReads : reads).push([method, i]);
        const body = replies[i];
        const deliver = () =>
          send({
            data: [
              { turnId: ids[i], item: { type: "agentMessage", id: "reply", text: body } },
              {
                turnId: ids[i],
                item: {
                  type: "userMessage",
                  id: "prompt",
                  content: [{ type: "text", text: prompts[i] }],
                },
              },
            ],
            nextCursor: null,
          });
        if (holdDetail && readDetail) { deliverDetail = deliver; holdDetail = false; }
        else if (i === 0) deliverFirst = deliver;
        else deliver();
      } else {
        if (method === "thread/resume" || method.endsWith("readState/update"))
          actions.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const row = (i) => page.locator(`#session-entry-${ids[i]} .session-row`);
    const preview = page.getByRole("dialog", { name: "Session preview" });
    const lastActive = page.locator("#catalog-preview-last-active");
    const activityTime = lastActive.locator("time[datetime]");
    const next = preview.getByRole("button", { name: "Next session" });
    const previous = preview.getByRole("button", { name: "Previous session" });
    await page
      .locator(`#session-entry-${ids[2]} .snippet-line.agent`)
      .waitFor();
    const originalReads = [...reads];
    assert(deliverFirst);
    const draft = page.locator("#catalog-preview-draft");
    const draftText = page.locator("#catalog-preview-draft-text");
    const fileItems = page.locator("#catalog-preview-draft-files li");
    const drafts = page.locator('#filters [data-filter="drafts"]');
    if (await drafts.isVisible()) await drafts.click();
    else await page.locator("#more-filters").selectOption("drafts");
    await row(1).waitFor({ state: "detached" });
    await row(0).press("p");
    await preview.getByRole("heading", { name: "Unsent draft" }).waitFor();
    assert.equal(await draftText.textContent(), unsent);
    await preview.getByRole("list", { name: "Attachments", exact: true }).waitFor();
    assert.deepEqual(await fileItems.allTextContents(), filenames);
    assert.equal(await page.evaluate(() => window.previewBodyReads), 0);
    await preview.getByText(/No excerpt/).waitFor();
    await preview.getByRole("button", { name: "Close" }).click();
    assert.equal(await draftText.textContent(), "");
    assert.equal(await fileItems.count(), 0);
    await page.locator('#filters [data-filter="all"]').click();
    await row(2).waitFor();
    if (phone) {
      await page.locator(`#session-entry-${ids[0]} .row-more`).tap();
      await page.getByRole("menuitem", { name: "Preview session" }).tap();
    } else await row(0).press("p");
    await preview.waitFor();
    assert(await draft.isHidden());
    assert.equal(await draftText.textContent(), "");
    assert.equal(
      await preview.locator(".catalog-preview-body").getAttribute("aria-label"),
      "Session details",
    );
    await preview.getByText(/No excerpt/).waitFor();
    const previewStatus = preview.getByRole("status", { name: "Session status" });
    assert.match(await lastActive.innerText(), /Last active/);
    assert.equal(await activityTime.getAttribute("datetime"), "2025-11-15T01:07:27.000Z");
    assert.match(await activityTime.innerText(), /Nov(?:ember)? 14,? 2025/i);
    assert.match(await activityTime.innerText(), /5:07(?::27)?\s*PM/i);
    assert.match(await activityTime.getAttribute("title"), /5:07:27\s*PM/i);
    await previewStatus.getByText("Idle", { exact: true }).waitFor();
    const branch = page.locator("#catalog-preview-branch");
    await preview.getByRole("img", { name: `Recorded Git branch: ${branches[0]}`, exact: true }).waitFor();
    const position = preview.locator("#catalog-preview-position");
    const promptEnd = preview.locator("#catalog-preview-prompt-ending");
    const replyEnd = preview.locator("#catalog-preview-reply-ending");
    assert.equal(await position.innerText(), "1 of 3");
    const bounds = await next.boundingBox();
    const fixedNext = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    const pressNext = () => phone
      ? page.touchscreen.tap(fixedNext.x, fixedNext.y)
      : page.mouse.click(fixedNext.x, fixedNext.y);
    const directory = preview.locator("#catalog-preview-path-details");
    const summary = directory.locator("summary");
    await summary.getByText("north/studio", { exact: true }).waitFor();
    if (phone) await summary.tap();
    else await summary.press("Enter");
    assert.equal(await preview.locator("#catalog-preview-path-full").innerText(), directories[0]);
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: async (path) => { window.copiedPreviewValue = path; } },
    }));
    await directory.getByRole("button", { name: "Copy path" }).click();
    assert.equal(await page.evaluate(() => window.copiedPreviewValue), directories[0]);
    assert(await next.evaluate((button, p) => button.contains(document.elementFromPoint(p.x, p.y)), fixedNext),
      "The paging target stays under the pointer after content expands");
    await pressNext();
    await preview.getByText(replies[1], { exact: true }).waitFor();
    await previewStatus.getByText("Approval", { exact: true }).waitFor();
    assert.equal(await activityTime.getAttribute("datetime"), "2025-11-14T20:15:00.000Z");
    assert.equal(await position.innerText(), "2 of 3");
    assert.equal(await directory.evaluate((node) => node.open), false);
    const copyLink = preview.getByRole("button", { name: "Copy session link", exact: true });
    const expectedLink = new URL(origin);
    expectedLink.searchParams.set("thread", ids[1]);
    if (phone) await copyLink.tap();
    else await copyLink.press("Enter");
    assert.equal(await page.evaluate(() => window.copiedPreviewValue), expectedLink.href);
    assert.equal(await position.innerText(), "2 of 3");
    assert.equal(new URL(page.url()).searchParams.get("thread"), null);
    const fits = await copyLink.evaluate((button) => {
      const bounds = button.closest("dialog").getBoundingClientRect();
      const rect = button.getBoundingClientRect();
      const close = document.querySelector("#catalog-preview-close").getBoundingClientRect();
      return rect.left >= bounds.left && close.right <= bounds.right &&
        rect.height >= 44 && rect.width >= 44;
    });
    assert(fits);
    await page.evaluate(() => { window.copiedPreviewValue = null; });
    await copyLink.focus();
    await page.keyboard.down("Space");
    await page.keyboard.press("ArrowLeft");
    assert.equal(await position.innerText(), "1 of 3");
    await page.keyboard.up("Space");
    assert.equal(await page.evaluate(() => window.copiedPreviewValue), null);
    await preview.press("ArrowRight");
    await page.evaluate(() => {
      navigator.clipboard.writeText = async () => { throw new Error("Clipboard unavailable"); };
    });
    await copyLink.press("Enter");
    const manual = page.getByRole("dialog", { name: "Clipboard unavailable" });
    const manualLink = manual.getByRole("textbox");
    assert.equal(await manualLink.inputValue(), expectedLink.href);
    assert.equal(await manualLink.evaluate((field) => field.value.slice(field.selectionStart, field.selectionEnd)), expectedLink.href);
    await manual.getByRole("button", { name: "Close" }).click();
    assert.equal(await position.innerText(), "2 of 3");
    await summary.getByText("south/studio", { exact: true }).waitFor();
    await assertReadableInRtl(position, "The current position precedes the total in a right-to-left layout");
    assert.equal(await branch.innerText(), branches[1]);
    assert(await branch.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
    assert(await promptEnd.isHidden());
    assert.equal(
      await preview.locator("#catalog-preview-prompt").textContent(),
      prompts[1],
    );
    deliverFirst();
    await row(0).getByText(replies[0]).waitFor();
    assert(await preview.getByText(replies[1], { exact: true }).isVisible());
    await next.focus();
    assert(await next.evaluate((button, p) => button.contains(document.elementFromPoint(p.x, p.y)), fixedNext),
      "The paging target stays under the pointer when the session changes");
    await pressNext();
    assert.equal(await position.innerText(), "3 of 3");
    const inactive = previewStatus.getByText("Saved", { exact: true });
    await inactive.waitFor();
    assert.equal(await inactive.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
    assert(await lastActive.isHidden());
    assert.equal(await activityTime.count(), 0);
    assert(await directory.isHidden());
    assert.equal(await preview.locator("#catalog-preview-directory").innerText(), "/kit");
    assert(await branch.isHidden());
    assert.equal(
      await preview.locator("#catalog-preview-prompt").textContent(),
      "q".repeat(238),
    );
    assert.equal(
      await preview.locator(".preview-reply").textContent(),
      "Details ".repeat(30).trimEnd(),
    );
    assert(await promptEnd.isVisible());
    assert(await replyEnd.isVisible());
    for (const [role, size] of [
      ["prompt", phone ? 16 : 24],
      ["reply", phone ? 24 : 16],
    ]) {
      const sizes = await preview
        .locator(`#catalog-preview-${role}, #catalog-preview-${role}-ending`)
        .evaluateAll((nodes) =>
          nodes.map((node) => getComputedStyle(node).fontSize),
        );
      assert.deepEqual(sizes, [`${size}px`, `${size}px`]);
    }
    const accessible = await preview.ariaSnapshot();
    for (const label of [
      "Session 3 of 3",
      "Prompt continues in the conversation.",
      "Reply continues in the conversation.",
    ])
      assert(accessible.includes(label), label);
    assert(await next.isDisabled());
    assert(await next.evaluate((button) => button === document.activeElement), "Focus stays on Next at the last session");
    const activate = (button) => phone ? button.tap() : button.press("Enter");
    readDetail = true;
    const readPrompt = preview.getByRole("button", { name: "Read full prompt", exact: true });
    const readReply = preview.getByRole("button", { name: "Read full reply", exact: true });
    await activate(readPrompt);
    await preview.getByRole("button", { name: "Show prompt excerpt" }).waitFor();
    assert.equal(await preview.locator("#catalog-preview-prompt").textContent(), prompts[2]);
    await activate(readReply);
    const fold = preview.getByRole("button", { name: "Show reply excerpt" });
    await fold.waitFor();
    assert.equal(await preview.locator("#catalog-preview-reply").textContent(), replies[2]);
    const replyText = preview.locator("#catalog-preview-reply");
    const previousReply = replies[2];
    replies[2] = previousReply + "The corrected date is Tuesday.";
    const earlierReads = detailReads.length;
    const catalogReads = reads.length;
    peer.send(JSON.stringify({
      method: "item/completed",
      params: { threadId: ids[2], turnId: ids[2], item: { type: "agentMessage", id: "reply", text: replies[2] } },
    }));
    await readReply.waitFor();
    await activate(readReply);
    await fold.waitFor();
    assert.equal(await replyText.textContent(), replies[2]);
    assert(detailReads.slice(earlierReads).some(([method]) => method === "thread/items/list"));
    assert.deepEqual(reads.slice(catalogReads), [["thread/turns/list", 2]]);
    reads.splice(catalogReads);
    detailReads.splice(earlierReads);
    assert(await replyEnd.isHidden());
    await activate(fold);
    assert(await replyEnd.isVisible());
    const keepReads = detailReads.length, keepCatalog = reads.length;
    holdDetail = true;
    await activate(readReply);
    await preview.getByRole("button", { name: "Loading reply…" }).waitFor();
    const oldResponse = deliverDetail;
    replies[2] = replies[2].replace("Tuesday", "January");
    peer.send(JSON.stringify({
      method: "thread/status/changed",
      params: { threadId: ids[2], status: threads[2].status },
    }));
    // The catalog can learn a new ending without receiving an item-completion notification.
    await page.locator("#refresh").evaluate((control) => control.click());
    await page.waitForFunction((expected) => {
      const field = document.querySelector("#catalog-preview-reply");
      const button = document.querySelector("#catalog-preview-reply-read");
      return field.textContent === expected || (!button.hidden && button.textContent === "Read full reply");
    }, replies[2]);
    oldResponse();
    if (await readReply.isVisible()) await activate(readReply);
    await fold.waitFor();
    assert.equal(await replyText.textContent(), replies[2]);
    await activate(fold);
    reads.splice(keepCatalog);
    detailReads.splice(keepReads);
    holdDetail = true;
    await activate(readReply);
    await preview.getByRole("button", { name: "Loading reply…" }).waitFor();
    await activate(previous);
    await preview.getByText(replies[1], { exact: true }).waitFor();
    deliverDetail();
    await activate(next);
    await readReply.waitFor();
    assert(await replyEnd.isVisible());
    assert(await promptEnd.isVisible());
    assert.deepEqual(detailReads, Array(3).fill(["thread/items/list", 2]));
    readDetail = holdDetail = false;
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    assert(await preview.isVisible());
    assert.equal(await position.innerText(), "3 of 3");
    await page.keyboard.press("Shift+Tab");
    assert(await previous.evaluate((button) => button === document.activeElement));
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    assert(await previous.isDisabled());
    assert(await previous.evaluate((button) => button === document.activeElement), "Focus stays on Previous at the first session");
    await page.keyboard.press("Enter");
    assert.equal(await position.innerText(), "1 of 3");
    await page.keyboard.press("Tab");
    assert(await next.evaluate((button) => button === document.activeElement));
    await page.keyboard.press("ArrowRight");
    assert.equal(await position.innerText(), "2 of 3");
    await page.keyboard.press("ArrowLeft");
    await preview.getByText(prompts[0], { exact: true }).waitFor();
    assert(await promptEnd.isHidden());
    assert(await replyEnd.isHidden());
    await preview.press("Escape");
    await preview.waitFor({ state: "hidden" });
    assert.equal(await branch.textContent(), "");
    assert.equal(await activityTime.count(), 0);
    assert.equal(await page.locator(".unread-dot").count(), ids.length);
    assert.equal(new URL(page.url()).searchParams.get("thread"), null);
    const actionsButton = page.locator("#selection-actions");
    if (phone) await page.locator("#select-sessions").tap();
    for (const index of [2, 0]) {
      if (phone) await row(index).tap();
      else await row(index).click({ modifiers: ["Control"] });
    }
    const selectedCount = page.locator("#session-selection-count");
    assert.equal(await selectedCount.innerText(), "2 selected");
    await assertReadableInRtl(selectedCount, "The count precedes selected in a right-to-left layout");
    const selectedPreview = page.getByRole("dialog", {
      name: "Selected sessions",
      exact: true,
    });
    if (phone) await actionsButton.tap();
    else await actionsButton.press("ArrowDown");
    const selectionAction = page.getByRole("menuitem", {
      name: "Preview selected sessions",
      exact: true,
    });
    assert.equal(await selectionAction.count(), 1);
    if (phone) await selectionAction.tap();
    else await selectionAction.press("Enter");
    await selectedPreview.getByText(prompts[0], { exact: true }).waitFor();
    assert.equal(
      await page.locator("#catalog-preview-position").textContent(),
      "1 of 2",
    );
    assert.equal(await activityTime.getAttribute("datetime"), "2025-11-15T01:07:27.000Z");
    await page.locator("#catalog-preview-next").click();
    assert.equal(
      await page.locator("#catalog-preview-position").textContent(),
      "2 of 2",
    );
    assert(await lastActive.isHidden());
    assert.equal(
      await page.locator(".preview-reply").textContent(),
      "Details ".repeat(30).trimEnd(),
    );
    await page.locator("#catalog-preview-close").click();
    assert(await actionsButton.evaluate((n) => n === document.activeElement));
    assert.equal(
      await page.locator(".session-entry[data-selected]").count(),
      2,
    );
    assert.equal(await page.locator(".unread-dot").count(), 3);
    await page.locator("#query").fill("Similar");
    await row(1).press("p");
    await preview.getByText(prompts[1], { exact: true }).waitFor();
    peer.send(
      JSON.stringify({
        method: "thread/archived",
        params: { threadId: ids[1] },
      }),
    );
    await preview.waitFor({ state: "hidden" });
    assert.equal(
      await page.locator("#catalog-preview-prompt").textContent(),
      "",
    );
    if (phone) await actionsButton.tap();
    else await actionsButton.press("ArrowDown");
    await selectionAction.click();
    await selectedPreview.waitFor();
    peer.send(
      JSON.stringify({
        method: "thread/archived",
        params: { threadId: ids[2] },
      }),
    );
    await page
      .locator("#catalog-preview-position")
      .getByText("1 of 1", { exact: true })
      .waitFor();
    assert.equal(
      await page.locator(".preview-reply").textContent(),
      replies[0],
    );
    // Release Open after a peer rename invalidates the query, before the next paint.
    const open = selectedPreview.getByRole("button", { name: "Open session" });
    await open.focus();
    await page.keyboard.down("Space");
    await page.evaluate(() => {
      const frame = window.requestAnimationFrame.bind(window);
      window.previewPaintQueued = new Promise((resolve) => {
        window.requestAnimationFrame = (callback) => {
          window.requestAnimationFrame = frame;
          window.finishPreviewPaint = () => frame(callback);
          resolve();
          return 1;
        };
      });
    });
    threads[0].name = "Different report";
    peer.send(
      JSON.stringify({
        method: "thread/name/updated",
        params: { threadId: ids[0], threadName: threads[0].name },
      }),
    );
    await page.evaluate(() => window.previewPaintQueued);
    await page.keyboard.up("Space");
    await page.evaluate(() => window.finishPreviewPaint());
    await selectedPreview.waitFor({ state: "hidden" });
    assert.equal(new URL(page.url()).searchParams.get("thread"), null);
    assert.equal(
      await page.locator("#catalog-preview-reply").textContent(),
      "",
    );
    assert.deepEqual(reads, originalReads);
    assert.deepEqual(actions, []);
    assert.equal(await page.evaluate(() => window.previewBodyReads), 0);
  } finally {
    await page.close();
  }
}
(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch();
  try {
    await verify(browser, false);
    await verify(browser, true);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
