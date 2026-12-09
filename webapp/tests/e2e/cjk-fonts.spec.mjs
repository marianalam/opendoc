// CJK in a document asks for a covering face only when the deployment declares
// it, only from our own origin, and says so when that declared face cannot be
// loaded. An undeclared face is skipped silently.
//
// `109` HF-176: more than half the text of two corpus documents rendered as
// notdef boxes. Two separate things had to be true for that, and this file and
// the Rust guards split them:
//
//   * **Does the engine draw CJK once a face is registered?** Proved in
//     `casual-doc-layout/tests/cjk_coverage.rs` (the resolved face's own `cmap`
//     maps each scalar) and `casual-doc-render/tests/cjk_paint.rs` (the raster
//     differs from the notdef box's). Those are deterministic and offline.
//   * **Does the browser ask for that face, from us, when a document needs it
//     and the deployment has it?** That is this file. A unit test over `fontKeyForCodePoint` would
//     still pass if the fetch/register path never ran — the same reasoning
//     `emoji-rendering.spec.mjs` records for the emoji bucket.
//
// The assertions here are deliberately about the REQUEST and the REFUSAL, not
// about painted CJK pixels. Loading a real CJK face in a browser test would mean
// a ~16.4 MB download, and the optional faces are not committed, so a spec that
// waited for glyphs would either need the network in CI or would silently assert
// nothing when the fetch failed. The painted-pixel guarantee is proved by the
// Rust guards instead, where it can be deterministic.
import { test, expect, gotoEditor, clickIntoFirstPage } from "./fixtures.mjs";

/** Our own origin's script-font directory — where every COMMITTED document font
 *  comes from, and every optional one too on a deployment that has declared them
 *  provisioned. Matching the path rather than a full URL keeps this correct for
 *  whatever host:port the test server is on. */
const OUR_ORIGIN_FONTS = /\/assets\/fonts\/script\//;

/** Route pattern for the CJK faces alone.
 *
 * Deliberately NOT the whole font directory. The named Latin faces are
 * committed and fetched eagerly, and `gotoEditor` waits for
 * `document.body.dataset.fontsReady`, so aborting the directory wholesale hangs
 * the editor before the test has begun — which is how the first version of this
 * spec failed, with a timeout in the fixture rather than an assertion.
 */
const CJK_ROUTE = "**/assets/fonts/script/NotoSansCJK*";

/** The third-party CDN every document font used to come from. The editor may
 *  not reach it, or any other origin, for any face. */
const THIRD_PARTY = /cdn\.jsdelivr\.net/;

/** A CJK region face, by filename. Matching the file rather than a bucket key
 *  survives a change of region without going quietly green — the mistake
 *  `emoji-rendering.spec.mjs` records making twice with its own matcher. */
const CJK_FACE = /NotoSansCJK(jp|kr|sc)-Regular\.otf$/;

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

test("an undeclared CJK face is never requested, and nothing is reported", async ({
  page,
  consoleErrors,
}) => {
  const requests = [];
  const fontWarnings = [];
  page.on("request", (request) => requests.push(request.url()));
  page.on("console", (message) => {
    if (message.type() === "warning" && message.text().startsWith("font ")) {
      fontWarnings.push(message.text());
    }
  });

  await gotoEditor(page);
  await clickIntoFirstPage(page);

  // The Thai letter needs a COMMITTED face. Its request shows that the editor
  // has run its coverage check for this edit, so the absence of a CJK request
  // below is a decision and not a check that had not happened yet.
  const thai = page.waitForResponse(/NotoSansThai-Regular\.ttf$/);
  await page.keyboard.insertText("中文字ก");
  await expect(page.locator("#a11yDocument")).toContainText("中文字ก");
  expect((await thai).status()).toBe(200);

  expect(requests.filter((url) => CJK_FACE.test(url))).toEqual([]);
  await expect(page.locator("#status")).not.toContainText(/could not load/i);
  expect(fontWarnings).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("a declared CJK face is asked of us once, and its failure is reported", async ({
  page,
  baseURL,
}) => {
  const requests = [];
  page.on("request", (request) => requests.push(request.url()));

  // What a deployment that has run `tools/provision-script-fonts.mjs` for this
  // one face declares. The 404 is simulated: no font is downloaded.
  await page.addInitScript(() => {
    window.OPENDOC_PROVISIONED_FONTS = ["NotoSansCJKsc-Regular.otf"];
  });
  await page.route(CJK_ROUTE, (route) => route.fulfill({ status: 404 }));

  await gotoEditor(page);
  await clickIntoFirstPage(page);
  // Coverage-driven: a Latin document must not pay for a declared face.
  expect(requests.filter((url) => CJK_FACE.test(url))).toEqual([]);

  await page.keyboard.insertText("中文字");
  await expect(page.locator("#a11yDocument")).toContainText("中文字");

  // The status line says what could not be loaded and what the reader will see.
  await expect(page.locator("#status")).toContainText(/could not load/i, {
    timeout: 20_000,
  });
  await expect(page.locator("#status")).toContainText("▯");

  // One request for three characters, to our own origin, with no second source.
  // (A LATER edit may retry, so this is asserted before typing again.)
  expect(requests.filter((url) => CJK_FACE.test(url))).toEqual([
    new URL("/assets/fonts/script/NotoSansCJKsc-Regular.otf", baseURL).href,
  ]);

  // And the editor is still usable — a font outage must not cost the document.
  await page.keyboard.insertText("Z");
  await expect(page.locator("#a11yDocument")).toContainText("Z");
});

test("a Latin-only document never asks for a script fallback face at all", async ({
  page,
  consoleErrors,
}) => {
  const fontRequests = [];
  page.on("request", (request) => {
    if (OUR_ORIGIN_FONTS.test(request.url())) fontRequests.push(request.url());
  });

  await gotoEditor(page);
  await clickIntoFirstPage(page);
  await page.keyboard.insertText("Plain latin text.");
  await expect(page.locator("#a11yDocument")).toContainText("Plain latin text.");

  // The named Latin faces are provisioned eagerly and legitimately; no SCRIPT
  // fallback face may be. A document that pays 16 MB for text it does not
  // contain is the other half of getting provisioning wrong.
  const scriptFallbacks = fontRequests.filter((url) =>
    /NotoSans(CJK|Arabic|Devanagari|Bengali|Thai|Hebrew|Symbols2)/.test(url),
  );
  expect(scriptFallbacks).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

// The whole chain, for real, with no network and nothing mocked: a COMMITTED
// face.
//
// No CJK test above receives a real font, so none of them proves that a face
// actually arrives, verifies, registers and repaints. Proving that
// needs a face present on this origin in every environment, CI included, and a
// committed one is exactly that. `ก` (U+0E01, THAI CHARACTER KO KAI) is covered
// by no bundled face and routes to the committed `thai` bucket, so inserting
// one exercises the complete path. (It was `☐`, through the `symbols` bucket,
// until the engine bundled a symbol face that draws `☐` itself: the chain
// under test is the same, only the character that needs it changed.)
//
//   missingCoverage() → fallbackKeysFor → fetch from OUR origin → SHA-256
//   verify → registerFallbackFont → re-paginate → repaint
//
// If any link in that breaks, either the request never happens or verification
// throws and the status line says "Could not load". Both are asserted here, so
// the test cannot pass by the chain quietly not running.
test("a committed face arrives from our own origin, verifies, and registers", async ({
  page,
  consoleErrors,
}) => {
  const responses = [];
  page.on("response", (response) => {
    if (/NotoSansThai-Regular\.ttf$/.test(response.url())) {
      responses.push({ url: response.url(), status: response.status() });
    }
  });

  await gotoEditor(page);
  await clickIntoFirstPage(page);
  expect(responses).toEqual([]); // coverage-driven: not yet needed

  await page.keyboard.insertText("ก");
  await expect(page.locator("#a11yDocument")).toContainText("ก");

  await expect
    .poll(() => responses.length, { timeout: 20_000 })
    .toBeGreaterThan(0);
  expect(responses[0].url).toMatch(OUR_ORIGIN_FONTS);
  expect(responses[0].url).not.toMatch(THIRD_PARTY);
  // 200, not a 404. A committed face has no `upstream` address and the editor
  // never falls back to one, so a 404 here would simply be tofu with no second
  // chance.
  expect(responses[0].status).toBe(200);

  // Verification passed and registration succeeded. A SHA-256 mismatch or a
  // blob the shaper rejected surfaces as the refusal, never as silence.
  await expect(page.locator("#status")).not.toContainText(/could not load/i);
  expect(consoleErrors).toEqual([]);
});

test("reopening the same filename registers its fallback on the new document", async ({ page, consoleErrors }) => {
  let requests = 0;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/NotoSansThai-Regular.ttf", async (route) => {
    if (++requests === 2) await held;
    await route.continue();
  });
  await gotoEditor(page);
  const file = { name: "thai.txt", mimeType: "text/plain", buffer: Buffer.from("ก") };
  const canvas = page.locator(".page-wrap canvas").first();

  await page.locator("#file").setInputFiles(file);
  await expect.poll(() => requests).toBe(1);
  await expect(page.locator("body")).toHaveAttribute("data-fonts-ready", "true");
  const firstPaint = await canvas.evaluate((element) => element.toDataURL());

  await page.locator("#file").setInputFiles(file);
  await expect.poll(() => requests).toBe(2);
  await expect(page.locator("body")).not.toHaveAttribute("data-fonts-ready", "true");
  expect(await canvas.evaluate((element) => element.toDataURL())).not.toBe(firstPaint);
  release();
  await expect(page.locator("body")).toHaveAttribute("data-fonts-ready", "true");
  expect(await canvas.evaluate((element) => element.toDataURL())).toBe(firstPaint);
  expect(consoleErrors).toEqual([]);
});

test("a pending fallback survives replacement without touching the freed document", async ({ page, consoleErrors }) => {
  page.on("console", (message) => { if (message.type() === "warning") consoleErrors.push(message.text()); });
  let requests = 0;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/NotoSansThai-Regular.ttf", async (route) => {
    requests++;
    await held;
    await route.continue();
  });
  await gotoEditor(page);
  const file = (text) => ({ name: "thai.txt", mimeType: "text/plain", buffer: Buffer.from(text) });

  await page.locator("#file").setInputFiles(file("First ก"));
  await expect.poll(() => requests).toBe(1);
  await page.locator("#file").setInputFiles(file("Second ก"));
  await expect(page.locator("#a11yDocument")).toContainText("Second ก");
  await expect(page.locator("body")).not.toHaveAttribute("data-fonts-ready", "true");
  const canvas = page.locator(".page-wrap canvas").first();
  const before = await canvas.evaluate((element) => element.toDataURL());
  release();

  await expect(page.locator("body")).toHaveAttribute("data-fonts-ready", "true");
  expect(await canvas.evaluate((element) => element.toDataURL())).not.toBe(before);
  await expect(page.locator("#a11yDocument")).toContainText("Second ก");
  expect(requests).toBe(1);
  expect(consoleErrors).toEqual([]);
});
