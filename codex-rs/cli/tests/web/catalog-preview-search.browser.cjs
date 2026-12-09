const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 860 },
    isMobile: phone, hasTouch: phone,
  });
  page.setDefaultTimeout(6000);
  const ids = [1, 2].map((n) => `10000000-0000-4000-8000-00000000000${n}`);
  const term = "[A+]", title = "Sign review";
  // The last cached word continues beyond the excerpt.
  const reply = ("Line for " + term + ". ").padEnd(235, "r") + " cafÉclair checks are complete.";
  const data = ids.map((id, i) => ({ id, name: title, cwd: "/gallery", historyMode: "paginated",
    updatedAt: 1800000030 - i, status: { type: "idle" }, canAcceptDirectInput: true }));
  const draft = "Review these notes.\n\nFinal [a+] is marked.";
  const rpc = [];
  let peer;
  try {
    await page.addInitScript(({ id, text }) => sessionStorage.setItem(`codex-draft:${id}`, text), { id: ids[0], text: draft });
    await fixture(ids, (request) => {
      const { method, id, params } = request;
      peer = request.peer;
      if (method === "thread/resume" || method.endsWith("readState/update") ||
          method === "turn/start" || method === "thread/turns/list" || method === "thread/items/list") rpc.push(method);
      let result;
      if (method === "thread/list") result = { data: params.sectionId || params.sourceKinds?.length ? [] : data, nextCursor: null };
      else if (method === "thread/turns/list") result = { data: [{ id: "done", status: "completed", items: [] }], nextCursor: null };
      else if (method === "thread/items/list") result = { data: [
        { item: { id: "r", type: "agentMessage", text: params.threadId === ids[0] ? reply : "Confirm [a+] on the label." } },
        { item: { id: "p", type: "userMessage", content: [{ type: "text", text: "Review [A+] at the entrance." }] } },
      ], nextCursor: null };
      else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const row = (id) => page.locator(`#session-entry-${id}`);
    const query = page.locator("#query");
    const preview = page.getByRole("dialog", { name: "Session preview" });
    const open = async (id) => {
      if (phone) {
        await row(id).locator(".row-more").tap();
        await page.getByRole("menuitem", { name: "Preview session" }).tap();
      } else await row(id).locator(".session-row").press("p");
      await preview.waitFor();
    };
    await row(ids[1]).locator(".snippet-line.agent").waitFor();
    assert.equal(reply.slice(236, 240), "cafÉ");
    const expectedReads = [...rpc];
    await query.fill("café");
    await row(ids[0]).locator("mark").filter({ hasText: "cafÉ" }).waitFor();
    await open(ids[0]);
    const text = preview.locator("#catalog-preview-reply");
    assert((await text.textContent()).endsWith("cafÉ"), "The expanded preview must include the match already shown in the result row");
    assert.equal(await text.locator("mark").innerText(), "cafÉ");
    assert(await preview.locator("#catalog-preview-reply-ending").isVisible());
    await preview.getByRole("button", { name: "Close" }).click();
    await query.fill(term);
    await row(ids[1]).locator(".snippet-line.agent mark").waitFor();
    await open(ids[0]);
    assert.equal(await text.locator("mark").innerText(), term);
    assert.equal(await preview.locator("#catalog-preview-prompt mark").innerText(), term);
    assert((await text.innerText()).endsWith("r"));
    await preview.getByRole("button", { name: "Next session" }).click();
    assert.equal(await text.locator("mark").innerText(), "[a+]");
    await text.locator("mark").evaluate(node => getSelection().selectAllChildren(node));
    peer.send(JSON.stringify({ method: "thread/name/updated", params: { threadId: ids[1], threadName: "New sign review" } }));
    await preview.getByRole("heading", { name: "New sign review" }).waitFor();
    assert.equal(await page.evaluate(() => getSelection().toString()), "[a+]");
    await preview.getByRole("button", { name: "Close" }).click();
    await query.fill("");
    await open(ids[0]);
    assert.equal(await text.locator("mark").count(), 0);
    assert((await text.innerText()).endsWith("r"));
    await preview.getByRole("button", { name: "Close" }).click();
    await query.fill("sign review");
    await open(ids[1]);
    assert.equal(await preview.locator("#catalog-preview-title mark").innerText(), "sign review");
    await preview.getByRole("button", { name: "Close" }).click();
    const drafts = page.locator('#filters [data-filter="drafts"]');
    if (await drafts.isVisible()) await drafts.click();
    else await page.locator("#more-filters").selectOption("drafts");
    await query.fill(term);
    await open(ids[0]);
    const draftText = preview.locator("#catalog-preview-draft-text");
    assert.equal(await draftText.textContent(), draft);
    assert.equal(await draftText.locator("mark").innerText(), "[a+]");
    assert.deepEqual(rpc, expectedReads);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const phone of [false, true]) await verify(browser, phone); }
  finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
