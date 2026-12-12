const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000001";
const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4MzMNAAQAAcw+Mn8tAAAAAElFTkSuQmCC";
const notice = "![Build chart](./plots/chart.png)";
const text = [
  notice,
  "[Guide](docs/guide.md)",
  "![Unavailable](missing.png)",
  "![Folder](assets/)",
  "![Remote](https://example.invalid/chart.png)",
  "![Network](//example.invalid/chart.png)",
  "![Unsupported](data:text/html,example)",
  "`![Literal](no.png)`",
  "\\![Escaped](no.png)",
].join("\n\n");
async function verify(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1360, height: 800 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    let socket, signalMissing;
    const missing = new Promise((resolve) => {
      signalMissing = resolve;
    });
    const reads = [],
      external = [];
    await fixture([id], ({ id: requestId, peer, method }) => {
      if (method !== "thread/resume") return false;
      socket = peer;
      peer.send(
        JSON.stringify({
          id: requestId,
          result: {
            thread: {
              id,
              name: "Image links",
              cwd: "/project",
              status: { type: "active", activeFlags: [] },
              canAcceptDirectInput: true,
            },
            initialTurnsPage: {
              data: [
                {
                  id: "turn",
                  status: "inProgress",
                  items: [{ type: "agentMessage", id: "answer", text }],
                },
              ],
              nextCursor: null,
            },
          },
        }),
      );
      return true;
    })(ctx);
    await ctx.route("https://example.invalid/**", (route) => {
      external.push(route.request().url());
      return route.abort();
    });
    await ctx.route(origin + "/local-file/preview", async (route) => {
      const request = route.request(),
        p = request.postDataJSON().path;
      reads.push(p);
      assert.equal(request.method(), "POST");
      assert.equal(request.headers().authorization, "Bearer test");
      if (p === "/project/missing.png") {
        if (reads.filter((path) => path === p).length === 1) {
          signalMissing(route);
          return;
        }
        return route.fulfill({ status: 404, json: { error: "Missing image" } });
      }
      if (p === "/project/docs/guide.md")
        return route.fulfill({
          json: {
            path: p,
            name: "guide.md",
            kind: "text",
            size: 30,
            text: "![Document image](./image.webp)\n\n![Unsafe](./unsafe.svg)",
            truncated: false,
          },
        });
      if (p === "/project/docs/unsafe.svg")
        return route.fulfill({
          json: {
            path: p,
            name: "unsafe.svg",
            kind: "image",
            dataUrl: "https://example.invalid/unsafe.svg",
          },
        });
      if (p === "/project/assets")
        return route.fulfill({
          json: { path: p, kind: "directory", entries: [] },
        });
      assert(
        ["/project/docs/image.webp", "/project/plots/chart.png"].includes(p),
      );
      return route.fulfill({
        json: { path: p, name: "figure", kind: "image", dataUrl: png },
      });
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(4500);
    await page.goto(origin + "/?thread=" + id + "#token=test");
    const reply = page.locator('[data-item-id="answer"] .rich'),
      display = reply.locator(".markdown-image-display");
    const thumb = (root, name, open = false) =>
      root.getByRole("button", {
        name: `${open ? "Hide" : "Show"} image: ${name}`,
        exact: true,
      });
    const hit = (el) => (mobile ? el.tap() : el.click());
    await reply.getByRole("link", { name: "Build chart" }).waitFor();
    assert.equal(await reply.locator(".markdown-image-toggle").count(), 3);
    assert.equal(await reply.locator("img").count(), 0);
    assert.deepEqual(reads, []);
    await hit(thumb(reply, "Build chart"));
    const image = display.getByRole("img", { name: "Build chart" });
    await image.waitFor();
    await image.evaluate((img) => img.decode());
    assert.equal(await image.evaluate((img) => img.naturalWidth), 1);
    const size = await image.boundingBox();
    assert(size.width <= (mobile ? 320 : 1360));
    socket.send(
      JSON.stringify({
        method: "item/agentMessage/delta",
        params: {
          threadId: id,
          turnId: "turn",
          itemId: "answer",
          delta: "\n\nNew details",
        },
      }),
    );
    await reply.getByText("New details", { exact: true }).waitFor();
    await image.waitFor();
    assert.deepEqual(reads, ["/project/plots/chart.png"]);
    const copied = await reply
      .locator("p")
      .first()
      .evaluate(async (p) => {
        const range = new Range();
        range.selectNodeContents(p);
        const { selectionMarkdown } = await import("/copy-markdown.js");
        const selected = window.getSelection();
        selected.removeAllRanges();
        selected.addRange(range);
        const raw = selected.toString();
        selected.removeAllRanges();
        return [selectionMarkdown(p.closest(".rich"), range), raw];
      });
    assert.deepEqual(copied, [notice, "Build chart"]);
    await hit(thumb(reply, "Unavailable"));
    const pending = await missing;
    await page.waitForFunction(() =>
      document
        .querySelector(".markdown-image-display")
        ?.textContent.includes("Loading"),
    );
    await hit(thumb(reply, "Folder"));
    await display
      .getByText("Inline preview unavailable for this file.")
      .waitFor();
    await pending
      .fulfill({ status: 404, json: { error: "Missing image" } })
      .catch(() => {});
    assert.equal(await reply.locator(".markdown-image-display").count(), 1);
    assert.equal(
      await thumb(reply, "Unavailable").getAttribute("aria-expanded"),
      "false",
    );
    await hit(thumb(reply, "Folder", true));
    assert.equal(await display.count(), 0);
    await hit(thumb(reply, "Unavailable"));
    await display.getByText("Missing image").waitFor();
    await hit(thumb(reply, "Unavailable", true));
    await hit(reply.getByRole("link", { name: "Guide" }));
    const preview = page.locator("#file-preview-content");
    await hit(thumb(preview, "Document image"));
    await preview.locator(".markdown-image-display img").waitFor();
    await hit(thumb(preview, "Unsafe"));
    await preview
      .getByText("Inline preview unavailable for this file.")
      .waitFor();
    assert.deepEqual(external, []);
    await hit(page.locator("#file-preview-source"));
    assert.equal(await preview.locator("img").count(), 0);
    await preview.getByText(/!\[Document image\]/).waitFor();
    await page.locator("#file-preview-close").click();
    const link = reply.getByRole("link", { name: "Build chart" });
    await link.click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Download", exact: true })
      .waitFor();
    assert.deepEqual(reads, [
      "/project/plots/chart.png",
      "/project/missing.png",
      "/project/assets",
      "/project/missing.png",
      "/project/docs/guide.md",
      "/project/docs/image.webp",
      "/project/docs/unsafe.svg",
    ]);
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) await verify(b, touch);
  } finally {
    await b.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
