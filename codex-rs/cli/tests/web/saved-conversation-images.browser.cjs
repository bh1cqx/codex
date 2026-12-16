const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1280, height: 800 },
    isMobile: touch,
    hasTouch: touch,
  });
  const select = (node) => (touch ? node.tap() : node.click());
  const threadId = "00000000-0000-4000-8000-000000000001";
  const turnId = "turn",
    itemId = "prompt";
  const ref = {
    turnId,
    itemId,
    index: 1,
    sourceKey: "message:0",
    width: 40,
    height: 20,
  };
  const request = {
    threadId,
    turnId,
    itemId,
    index: 1,
    sourceKey: "message:0",
  };
  let deliver;
  const reads = [];
  try {
    const image = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 40;
      canvas.height = 20;
      return canvas.toDataURL();
    });
    await fixture([threadId], ({ method, params, peer, id }) => {
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "test/0.178.0" });
      else if (method === "thread/resume") {
        assert.equal(params.initialTurnsPage.webSavedImages, true);
        send({
          thread: {
            id: threadId,
            name: "Image review",
            cwd: "/project",
            status: { type: "idle" },
            historyMode: "paginated",
          },
          initialTurnsPage: {
            nextCursor: null,
            data: [
              {
                id: turnId,
                status: "completed",
                items: [
                  {
                    type: "userMessage",
                    id: itemId,
                    clientId: "message",
                    content: [
                      { type: "text", text: "Read the image." },
                      { type: "image", imageRef: ref },
                    ],
                  },
                  {
                    type: "agentMessage",
                    id: "reply",
                    text: "Image review complete.",
                  },
                ],
              },
            ],
          },
        });
      } else if (method === "thread/images/read") {
        reads.push(params);
        if (reads.length === 1)
          peer.send(
            JSON.stringify({
              id,
              error: { code: -1, message: "Image temporarily unavailable" },
            }),
          );
        else if (reads.length === 2)
          send({ url: "data:image/png;base64,YQ==" });
        else deliver = () => send({ url: image });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + threadId + "#token=test");
    const opener = page.locator(".user-content > .attachment-opener");
    await expect(opener).toHaveAccessibleName("Retry attached image");
    assert.deepEqual(reads, [request]);
    await select(opener);
    const viewer = page.locator("#recorded-image");
    await expect(viewer).toBeVisible();
    await expect(viewer.getByRole("status")).toHaveText(
      "This saved image could not be displayed.",
    );
    await select(viewer.getByRole("button", { name: "Retry image" }));
    await expect(viewer.getByRole("status")).toHaveText("Loading image…");
    assert.deepEqual(reads, [request, request, request]);
    await select(viewer.getByRole("button", { name: "Close", exact: true }));
    deliver();
    await expect(opener).toHaveAccessibleName("Open attached image");
    await expect(opener.locator("saved-image-loader")).toBeHidden();
    await expect(viewer).toBeHidden();
    await select(opener);
    const full = viewer.getByRole("img", {
      name: "Attached image",
      exact: true,
    });
    await expect(full).toHaveAttribute("src", image);
    assert.equal(await full.evaluate((el) => el.naturalWidth), 40);
    assert.equal(reads.length, 3);
    await select(viewer.getByRole("button", { name: "Close", exact: true }));
    await expect(opener).toBeFocused();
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
