const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000081";
const prompt = "Review the draft.";
const update = "Checking the short list.";
const code = "const cost = '$inspect';\n";
const result = "First line\nSecond line  \n";
const markdown = "**Ready** for review.\n\n```js\n" + code + "```";

async function verify(browser, mobile) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 320 : 1360, height: 900 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  const writes = [], errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const row = (id) => page.locator(`#messages [data-item-id="${id}"]`);
  const press = (button) => mobile ? button.tap() : button.click();
  const picker = page.getByRole("dialog", { name: "Send to Slack" });
  const items = [
    { type: "userMessage", id: "request", content: [{ type: "text", text: prompt }] },
    { type: "agentMessage", id: "progress", phase: "commentary", text: update },
    { type: "commandExecution", id: "run", command: "print-report", cwd: "/project", status: "completed", exitCode: 0, aggregatedOutput: result },
    { type: "plan", id: "plan", text: "Review the report." },
    { type: "agentMessage", id: "reply", phase: "final_answer", text: markdown },
  ];
  async function share(control, recipient, expected, saved = true) {
    await control.scrollIntoViewIfNeeded();
    await press(control);
    await picker.waitFor();
    const before = writes.length;
    if (saved) await picker.getByRole("combobox").selectOption(recipient);
    else await picker.getByRole("textbox", { name: "Recipient", exact: true }).fill(recipient);
    assert.equal(writes.length, before);
    await press(picker.getByRole("button", { name: "Send", exact: true }));
    await picker.waitFor({ state: "hidden" });
    assert.equal(writes.length, before + 1);
    const last = writes.at(-1);
    assert.equal(last.threadId, threadId);
    assert.equal(last.input.length, 1);
    assert.deepEqual(JSON.parse(last.input[0].text.split("\n").at(-1)), { recipient, message: expected });
  }
  try {
    await fixture([threadId], ({ id, method, params, peer }) => {
      let response;
      if (method === "web/preferences/get") response = { palette: "github", colorScheme: "dark", copyFormat: "markdown", slackRecipients: ["#reviews", "@Dev Partner"] };
      else if (method === "thread/resume" || method === "thread/read") response = {
        thread: { id: threadId, name: "Report review", cwd: "/project", status: { type: "idle" }, historyMode: "paginated", canAcceptDirectInput: true },
        initialTurnsPage: { data: [{ id: "first", status: "completed", items }], nextCursor: null },
      };
      else if (method === "turn/start") { writes.push(params); response = {}; }
      else return false;
      peer.send(JSON.stringify({ id, result: response }));
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${threadId}#token=test`);
    await row("reply").waitFor();
    const draft = page.locator("#message");
    await draft.fill("Keep this draft.");
    const command = row("run");
    if (!(await command.locator(".command-output").isVisible())) await press(command.locator("summary"));
    await share(command.getByRole("button", { name: "Send command output to Slack" }), "#reviews", result);
    await share(row("request").getByRole("button", { name: "Send prompt to Slack" }), "@Dev Partner", prompt);
    await share(row("progress").getByRole("button", { name: "Send update to Slack" }), "Casey Lee", update, false);
    await share(row("plan").getByRole("button", { name: "Send plan to Slack" }), "#reviews", "Review the report.");
    await share(row("reply").getByRole("button", { name: "Send code to Slack" }), "#reviews", code);
    await share(row("reply").getByRole("button", { name: "Send reply to Slack" }), "#reviews", markdown);
    assert.equal(await draft.inputValue(), "Keep this draft.");
    assert.equal(new Set(writes.map((q) => q.clientUserMessageId)).size, 6);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const mobile of [false, true]) await verify(browser, mobile); }
  finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
