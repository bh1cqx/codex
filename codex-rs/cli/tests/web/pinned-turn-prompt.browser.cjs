const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { mockPreferences } = require("./preferences.browser.cjs");

const main = "00000000-0000-4000-8000-000000000074";
const other = "00000000-0000-4000-8000-000000000075";
const first = "First request — 東京 🪵 <report>";
const correction = "Correction — إعادة التقرير";
const code = "const answer = 42;";
const current = "Current request — résumé";
const prompt = (id, text) => ({ id, type: "userMessage", content: [{ type: "text", text }] });
const reply = (id) => ({
  id,
  type: "agentMessage",
  text: Array.from({ length: 24 }, (_, i) => `Paragraph ${i + 1} for ${id}. Review the ledger before proceeding.`).join("\n\n"),
});
const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEBoAAAAASUVORK5CYII=";
const briefTurn = (id, text) => ({
  id, status: "completed", items: [
    prompt(id + "-prompt", text),
    { id: id + "-reply", type: "agentMessage", text: "Done." },
  ],
});
const turns = [
  { id: "image-turn", status: "completed", items: [
    { id: "image-prompt", type: "userMessage", content: [{ type: "image", url: image }] },
    reply("image-answer"),
  ] },
  briefTurn("upper", "Review the outline"),
  briefTurn("lower", "Review the conclusion"),
  { id: "first-turn", status: "completed", items: [
    prompt("original", first + "\n\n```js\n" + code + "\n```\n\n" + "Use the supplied Unicode data. ".repeat(40)),
    { ...reply("first-answer"), text: Array.from({ length: 200 }, (_, i) => `Paragraph ${i + 1}.`).join("\n\n") },
    prompt("correction", correction), reply("corrected-answer"),
  ] },
  { id: "without-prompt", status: "completed", items: [reply("background-answer")] },
  { id: "current-turn", status: "inProgress", items: [prompt("latest-prompt", current), reply("live-answer")] },
];

const settle = (page) => page.evaluate(() => new Promise((done) =>
  requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))));
const item = (page, id) => page.locator(`#messages [data-item-id="${id}"]`);
function offset(node) {
  return node.evaluate((el) => el.getBoundingClientRect().top - document.getElementById("history").getBoundingClientRect().top);
}
async function place(page, id, position) {
  await item(page, id).evaluate((el, top) => {
    const view = document.getElementById("history");
    view.scrollTop += el.getBoundingClientRect().top - view.getBoundingClientRect().top - top;
  }, position);
  await settle(page);
}

async function verify(browser, phone, large = false) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1600, height: 800 },
    hasTouch: phone, isMobile: phone, reducedMotion: "reduce",
  });
  page.setDefaultTimeout(5000);
  try {
    const preferences = mockPreferences();
    if (large) preferences.replaceOnDisk({
      ...preferences.current, mobileFontSizes: { prompt: 24, reply: 24, other: 24 },
    });
    let peer;
    await fixture([main, other], (request) => {
      if (preferences.handle(request)) return true;
      if (!["thread/resume", "thread/read"].includes(request.method)) return false;
      peer = request.peer;
      const id = request.params.threadId;
      const data = id === main ? [...turns].reverse() : [
        { id: "another-turn", status: "completed", items: [reply("another-answer")] },
      ];
      peer.send(JSON.stringify({ id: request.id, result: {
        thread: { id, name: id === main ? "Ledger review" : "Other session", cwd: "/fixture",
          status: { type: id === main ? "active" : "idle" }, canAcceptDirectInput: true },
        initialTurnsPage: { data, nextCursor: null },
      } }));
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${main}#token=test`);
    await item(page, "live-answer").waitFor();
    const pin = page.locator("#pinned-turn-prompt");
    const latest = page.getByRole("button", { name: "Latest", exact: true });
    const composer = page.locator("#message");
    const use = (loc) => phone ? loc.tap() : loc.click();
    await composer.fill("Keep this draft here");
    await place(page, "first-answer", -160);
    assert(await pin.isHidden(), "Pinning is off by default");

    const marked = page.locator("#context-outline-list [aria-current=location]");
    if (!phone) {
      await page.locator("#context-outline summary").click();
      const height = await page.locator("#history").evaluate((node) => node.clientHeight);
      await page.locator("#message").focus();
      await place(page, "lower-prompt", height + 2);
      await marked.getByText("Review the outline", { exact: true }).waitFor();
      await place(page, "lower-prompt", height - 4);
      await marked.getByText("Review the conclusion", { exact: true }).waitFor();
      assert.equal(await marked.count(), 1);
      assert(await page.locator("#message").evaluate((field) => field === document.activeElement));
      assert(await pin.isHidden());
    }
    async function setPreference(device) {
      await use(page.getByRole("button", { name: "Preferences", exact: true }));
      const dialog = page.getByRole("dialog", { name: "Preferences", exact: true });
      const section = dialog.getByRole("group", { name: "Conversation", exact: true });
      const control = section.locator(`input[name="${device}PinTurnPrompt"]`);
      assert(!(await control.isChecked()));
      await control.check();
      await use(dialog.getByRole("button", { name: "Save", exact: true }));
      await dialog.waitFor({ state: "hidden" });
    }
    await setPreference(phone ? "desktop" : "mobile");
    assert(await pin.isHidden(), "Changing the other device must not enable pinning here");
    await setPreference(phone ? "mobile" : "desktop");
    if (!large) {
      const answer = item(page, "first-answer");
      await answer.evaluate(node => node.scrollIntoView({ block: "center" }));
      await settle(page);
      const query = await answer.evaluate(node => {
        const box = document.getElementById("pinned-turn-prompt").getBoundingClientRect();
        for (const paragraph of node.querySelectorAll("p")) {
          const range = new Range();
          range.selectNodeContents(paragraph);
          const first = range.getClientRects()[0];
          if (first && first.top >= box.top && first.top < box.bottom)
            return paragraph.textContent;
        }
      });
      assert(query, "The fixture needs a search match covered by the pinned prompt");
      await use(page.locator('.turn-recap[data-turn-id="first-turn"]').getByRole("button", { name: "Search this turn" }));
      await page.locator("#navigator-search").fill(query);
      await use(page.getByRole("option").filter({ hasText: query }));
      await page.locator("#navigator").waitFor({ state: "hidden" });
      await settle(page);
      assert(await answer.evaluate((node, query) => {
        const [hit] = CSS.highlights.get("conversation-find");
        const first = hit.getClientRects()[0];
        return hit.toString() === query && document.activeElement === node &&
          first.top >= document.getElementById("pinned-turn-prompt").getBoundingClientRect().bottom - 1;
      }, query), "Reveal the selected passage below the pinned prompt");
    }
    await place(page, "image-answer", -160);
    await pin.getByText("Attached image", { exact: false }).waitFor();
    assert.equal(await pin.locator("img").count(), 0, "Pin the attachment label without duplicating the image");
    if (phone) {
      const geometry = await pin.evaluate((el) => ({
        height: el.getBoundingClientRect().height,
        font: parseFloat(getComputedStyle(el).fontSize),
        overflow: document.documentElement.scrollWidth - innerWidth,
      }));
      assert(geometry.height >= 44 && geometry.overflow <= 1);
      if (large) assert.equal(geometry.font, 24);
    }
    const paneHeight = await page.locator("#history").evaluate((el) => el.clientHeight);
    await place(page, "lower-prompt", paneHeight + 2);
    await pin.getByText("Review the outline", { exact: true }).waitFor();
    await place(page, "lower-prompt", paneHeight - 4);
    await pin.getByText("Review the conclusion", { exact: true }).waitFor();
    if (!phone) await marked.getByText("Review the conclusion", { exact: true }).waitFor();
    await place(page, "lower-prompt", paneHeight + 2);
    await pin.getByText("Review the outline", { exact: true }).waitFor();
    await place(page, "lower-reply", paneHeight - 12);
    await pin.getByText("Review the conclusion", { exact: true }).waitFor();
    if (phone) await pin.tap(); else await pin.press("Enter");
    const lower = item(page, "lower-prompt");
    assert(await lower.evaluate((el) => el === document.activeElement), "Return to the lower turn's original prompt");
    const barAfterJump = await pin.boundingBox();
    if (barAfterJump)
      assert((await lower.boundingBox()).y >= barAfterJump.y + barAfterJump.height - 1, "The bar must not cover the jump target");
    await place(page, "background-answer", paneHeight - 4);
    await pin.waitFor({ state: "hidden" });
    const original = item(page, "original");
    await place(page, "original", -24);
    assert(await original.evaluate((el) => {
      const view = document.getElementById("history").getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      return rect.top < view.top && rect.bottom > view.top;
    }));
    assert(await pin.isHidden(), "A partially visible prompt must not be duplicated");
    await place(page, "first-answer", -160);
    await pin.getByText(first, { exact: false }).waitFor();
    assert((await pin.textContent()).includes(code), "Show literal code from the prompt");
    assert.equal(await pin.locator("a, img, pre, code").count(), 0);
    const bar = await pin.evaluate((el) => {
      const pane = document.getElementById("history");
      const history = pane.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      return {
        top: rect.top - history.top,
        left: rect.left - history.left - pane.clientLeft,
        width: rect.width,
        paneWidth: pane.clientWidth,
        columnWidth: document.getElementById("messages").getBoundingClientRect().width,
        height: rect.height,
        background: getComputedStyle(el).backgroundColor,
        promptBackground: getComputedStyle(document.querySelector(".message.user")).backgroundColor,
        reachable: el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
      };
    });
    assert(Math.abs(bar.top) <= 1 && Math.abs(bar.left) <= 1 && bar.reachable);
    assert(Math.abs(bar.width - bar.paneWidth) <= 1, "The pin spans the conversation pane");
    assert(bar.columnWidth < bar.width, "The transcript keeps its reading width");
    if (!large) assert.equal(bar.height, phone ? 44 : 32);
    assert.equal(bar.background, bar.promptBackground, "The pin uses the theme’s user prompt color");
    const readingLine = item(page, "first-answer");
    const before = await offset(readingLine);
    async function append(text) {
      peer.send(JSON.stringify({ method: "item/agentMessage/delta", params: {
        threadId: main, turnId: "current-turn", itemId: "live-answer", delta: text,
      } }));
      await item(page, "live-answer").getByText(new RegExp(text)).waitFor({ state: "attached" });
      await settle(page);
    }
    await append("A new line while reading history");
    assert(Math.abs(await offset(readingLine) - before) <= 1, "Streaming moved the earlier reading position");
    assert(await latest.isVisible());
    if (phone) await pin.tap(); else await pin.press("Enter");
    await pin.waitFor({ state: "hidden" });
    const view = await page.locator("#history").boundingBox();
    if (!phone) assert(await original.evaluate((el) => el === document.activeElement));
    const returned = await offset(original);
    assert(returned >= -1 && returned < view.height, "Activation should reveal the original user prompt");
    await place(page, "correction", 90);
    assert(await pin.isHidden() || !(await pin.textContent()).includes(correction), "A visible correction must not echo in the pin");
    await place(page, "corrected-answer", -160);
    await pin.getByText(correction, { exact: false }).waitFor();
    await place(page, "background-answer", -160);
    await pin.waitFor({ state: "hidden" });
    await place(page, "live-answer", -160);
    await pin.getByText(current, { exact: false }).waitFor();
    await use(latest);
    await latest.waitFor({ state: "hidden" });
    await append("Tail update after jumping to Latest");
    const gap = await page.locator("#history").evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    assert(Math.abs(gap) <= 1 && await latest.isHidden(), "Streaming should keep following the bottom");
    assert.equal(await composer.inputValue(), "Keep this draft here");
    if (!phone) {
      const currentOutline = page.locator("#context-outline-list button").filter({ hasText: current });
      await currentOutline.getByText("Working", { exact: false }).waitFor();
      peer.send(JSON.stringify({ method: "item/completed", params: {
        threadId: main, turnId: "current-turn", item: {
          id: "verify", type: "commandExecution", command: "check notes", status: "failed", exitCode: 1,
        },
      } }));
      await currentOutline.getByText("1 failed", { exact: false }).waitFor();
    }

    await use(page.locator("#back"));
    await pin.waitFor({ state: "hidden" });
    await use(page.locator(`.session-row[data-thread-id="${other}"]`));
    await item(page, "another-answer").waitFor();
    await place(page, "another-answer", -160);
    assert(await pin.isHidden(), "Another session must not inherit a pinned prompt");
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    await verify(browser, false);
    await verify(browser, true);
    await verify(browser, true, true);
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
