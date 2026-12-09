// Emoji in document content: the COLOUR face is optional.
//
// The engine bundles a monochrome emoji base, so an emoji does not wait on any
// download to be drawn. The colour upgrade is the coverage-driven `emoji` bucket
// (Noto Color Emoji, COLRv1), which this repository does not contain: it is
// requested only when the deployment declares it, and only from our own origin.
//
// These tests are about the REQUEST, against real content, because a unit test
// over `fontKeyForCodePoint` alone would still pass if the fetch path never
// asked for the bucket. No font is downloaded. Painted pixels are not checked
// here; `casual-doc-layout/tests/emoji_clusters.rs` covers the bundled base.
import { test, expect, gotoEditor, clickIntoFirstPage } from "./fixtures.mjs";

// Matched by FILENAME so a request to any origin or path is seen. If the ship
// build of the face changes, change this with it: a stale matcher records zero
// requests, which the declared-face test below would catch.
const EMOJI_FILE = "Noto-COLRv1.ttf";
const EMOJI_FONT = /Noto-COLRv1\.ttf(?:[?#]|$)/i;

// No test in this file may reach another origin. Every such request is recorded,
// aborted so that nothing leaves the machine, and fails the test that made it.
let externalRequests;
test.beforeEach(async ({ context, baseURL }) => {
  const ours = new URL(baseURL).origin;
  const external = (url) => /^https?:$/.test(url.protocol) && url.origin !== ours;
  externalRequests = [];
  context.on("request", (request) => {
    if (external(new URL(request.url()))) externalRequests.push(request.url());
  });
  await context.route(external, (route) => route.abort());
});
test.afterEach(() => {
  expect(externalRequests).toEqual([]);
});

async function insertGrinningFace(page) {
  await page.locator("#tabInsert").click();
  await page.locator('#panelInsert [data-command="insert.emoji"]').click();
  await expect(page.locator("#emojiDialog")).toBeVisible();
  await page.locator('#emojiGrid .glyph-cell[data-glyph="\u{1F600}"]').click();
}

/** Closes the picker and types a Thai letter, which needs a COMMITTED face. Its
 *  response shows that the editor has run its coverage check for the edits made
 *  so far. */
async function typeThaiAndAwaitItsFace(page) {
  await page.keyboard.press("Escape");
  await expect(page.locator("#emojiDialog")).toBeHidden();
  await clickIntoFirstPage(page);
  const thai = page.waitForResponse(/NotoSansThai-Regular\.ttf$/);
  await page.keyboard.insertText("ก");
  expect((await thai).status()).toBe(200);
}

test("an undeclared colour emoji face is never requested, and nothing is reported", async ({
  page,
  consoleErrors,
}) => {
  const fontRequests = [];
  const fontWarnings = [];
  page.on("request", (request) => {
    if (EMOJI_FONT.test(request.url())) fontRequests.push(request.url());
  });
  page.on("console", (message) => {
    if (message.type() === "warning" && message.text().startsWith("font ")) {
      fontWarnings.push(message.text());
    }
  });

  await gotoEditor(page);
  await clickIntoFirstPage(page);

  // Through the picker, which routes through the ordinary gated text path — the
  // same content an import produces.
  await insertGrinningFace(page);
  await expect(page.locator("#emojiDialog")).toHaveClass(/glyph-panel/);
  await expect(page.locator("#emojiDialog")).not.toHaveAttribute("aria-modal");
  await expect(page.locator("canvas.page").first()).toBeVisible();
  await expect(page.locator("#a11yDocument")).toContainText("\u{1F600}");
  await typeThaiAndAwaitItsFace(page);

  expect(fontRequests).toEqual([]);
  await expect(page.locator("#status")).not.toContainText(/could not load/i);
  expect(fontWarnings).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("a declared emoji face is asked of us once, not per glyph", async ({
  page,
  baseURL,
  consoleErrors,
}) => {
  const fontRequests = [];
  page.on("request", (request) => {
    if (EMOJI_FONT.test(request.url())) fontRequests.push(request.url());
  });
  await page.addInitScript((file) => {
    window.OPENDOC_PROVISIONED_FONTS = [file];
  }, EMOJI_FILE);
  // Never answered: the download stays pending for the whole test, and no font
  // is downloaded.
  await page.route(EMOJI_FONT, () => {});

  await gotoEditor(page);
  await clickIntoFirstPage(page);
  // The demo fixture has no emoji, so nothing should have been asked for yet.
  expect(fontRequests).toEqual([]);

  await insertGrinningFace(page);
  await expect.poll(() => fontRequests.length, { timeout: 15_000 }).toBe(1);

  // More emoji, reached through the picker's search so they are found whatever
  // category they live in.
  for (const name of ["fire", "rocket"]) {
    await page.locator("#emojiSearch").fill(name);
    await page.locator("#emojiGrid .glyph-cell").first().click();
  }
  // The editor stays usable while the face is pending.
  await typeThaiAndAwaitItsFace(page);
  await expect(page.locator("#a11yDocument")).toContainText("ก");

  expect(fontRequests).toEqual([
    new URL(`/assets/fonts/script/${EMOJI_FILE}`, baseURL).href,
  ]);
  expect(consoleErrors).toEqual([]);
});
