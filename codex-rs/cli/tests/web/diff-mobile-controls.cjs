async function openDiffControl(page, name) {
  const toggle = page.locator(`#diff-${name}-toggle`);
  if (
    (await toggle.isVisible()) &&
    (await toggle.getAttribute("aria-expanded")) !== "true"
  )
    await toggle.click();
}

module.exports = { openDiffControl };
