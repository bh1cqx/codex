const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser) {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  const id = "00000000-0000-4000-8000-000000000001";
  const lines = Array.from({ length: 510 }, (_, i) => `Line ${i} — ${"plain words ".repeat(24).trimEnd()}`);
  const plain = lines.join("\n");
  const rich = plain + " [Details](https://example.org/notes)";
  const prompt = { type: "userMessage", id: "prompt", content: [{ type: "text", text: "Report" }] };
  const message = (id, text) => ({ type: "agentMessage", id, text, phase: "final_answer" });
  const turn = { id: "turn", status: "completed", items: [prompt, message("formatted", rich), message("plain", plain)] };
  try {
    await fixture([id], ({ id: rpcId, method, peer }) => {
      if (!["thread/read", "thread/resume", "thread/turns/list"].includes(method)) return false;
      const data = { data: [turn], nextCursor: null };
      const thread = { id, name: "Long report", cwd: "/project", status: { type: "idle" }, historyMode: "paginated" };
      const result = method === "thread/turns/list" ? data : { thread, initialTurnsPage: data };
      peer.send(JSON.stringify({ id: rpcId, result }));
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + id + "#token=fixture");
    const body = page.locator('[data-item-id="plain"] > .rich');
    const chunks = body.locator(".reply-lines");
    await expect(chunks.first()).toBeAttached();
    const formatted = page.locator('[data-item-id="formatted"] > .rich');
    await expect(formatted.getByRole("link", { name: "Details" })).toHaveAttribute("href", "https://example.org/notes");
    assert.equal(await formatted.locator(".reply-lines").count(), 0);
    const copied = await body.evaluate(async el => {
      const { messageText } = await import("/copy-markdown.js");
      const selection = getSelection(), range = document.createRange();
      range.selectNodeContents(el.querySelector("p"));
      selection.removeAllRanges();
      selection.addRange(range);
      const selected = selection.toString();
      selection.removeAllRanges();
      return { selected, text: el.textContent, raw: messageText(el, "raw"), markdown: messageText(el, "markdown") };
    });
    for (const value of Object.values(copied)) assert.equal(value, plain);
    const middle = chunks.nth(5);
    await middle.evaluate(el => el.scrollIntoView({ block: "center" }));
    await expect.poll(() => middle.evaluate(el => {
      const range = document.createRange();
      range.setStart(el.firstChild, 0);
      range.setEnd(el.firstChild, 4);
      const glyph = range.getBoundingClientRect();
      return glyph.height > 0 && glyph.width > 0;
    })).toBe(true);
    await page.locator("#message").fill("Keep my draft");
    await expect(page.locator("#message")).toHaveValue("Keep my draft");
  } finally {
    await page.close();
  }
}
(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch();
  try { await check(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
