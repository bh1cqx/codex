// Deliver the browser's real visibility notification at a specific point in a catalog action.
async function deferFilterReveal(page) {
  await page.addInitScript(() => {
    let held = false;
    let delivery;
    window.catalogFilterReveal = {
      hold() { held = true; },
      release() {
        if (!delivery) return false;
        const notify = delivery;
        held = false;
        delivery = null;
        notify();
        return true;
      },
    };
    const Observer = window.IntersectionObserver;
    window.IntersectionObserver = class extends Observer {
      constructor(notify, options) {
        super((entries, observer) => {
          const entry = entries.at(-1);
          if (held && options?.root?.id === "catalog" &&
              entry.target.id === "catalog-controls" && !entry.isIntersecting &&
              entry.rootBounds && entry.boundingClientRect.bottom < entry.rootBounds.top) {
            delivery = () => notify(entries, observer);
          } else notify(entries, observer);
        }, options);
      }
    };
  });
  return {
    hold: () => page.evaluate(() => window.catalogFilterReveal.hold()),
    async release() {
      await page.waitForFunction(() => window.catalogFilterReveal.release());
      await page.evaluate(() => new Promise(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(resolve))));
    },
  };
}

module.exports = { deferFilterReveal };
