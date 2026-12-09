// `editor_fonts.mjs` provisions the fonts an opened document needs. These tests
// pin what it does about OPTIONAL faces (Japanese, Korean, Simplified Chinese and
// colour emoji — the four this repository does not contain):
//
//   * not provisioned by the deployment → skipped SILENTLY: no request, no
//     warning, no status message, nothing marked as loading or loaded;
//   * provisioned → requested from our own origin only, and a failure to
//     download or verify it is still reported like any other font failure.
//
// And what it must NOT change: the faces committed to the repository.
//
// Nothing here touches the network. `globalThis.fetch` is replaced with a stub
// that records every request and refuses any URL it was not told about.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { createFonts } from "../src/editor_fonts.mjs";
import {
  FONT_ORIGIN,
  NAMED_WEB_FONT_FACES,
  SCRIPT_FALLBACK_FONTS,
  allManifestFaces,
  fallbackKeysFor,
} from "../src/web_fonts.mjs";

const REPO = new URL("../../", import.meta.url);

// Code points that route to each bucket (see `fontKeyForCodePoint`).
const HIRAGANA = 0x3042; // jp
const HANGUL = 0xac00; // kr
const HAN = 0x4e2d; // sc, but dropped when jp or kr is also needed
const EMOJI = 0x1f600; // emoji (colour face)
const HEBREW = 0x05d0; // hebrew — committed
const THAI = 0x0e01; // thai — committed

const upstreamUrls = allManifestFaces()
  .map((face) => face.upstream)
  .filter(Boolean);

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const diskBytes = new Map();
/** The REAL bytes of a committed face, read from the repository, so the size and
 *  SHA-256 check in `fetchFontBytes` is the genuine one and not stubbed. */
async function committedBytes(face) {
  if (!diskBytes.has(face.file)) {
    const buf = await readFile(
      new URL(`webapp/assets/fonts/script/${face.file}`, REPO),
    );
    diskBytes.set(face.file, new Uint8Array(buf));
  }
  return diskBytes.get(face.file);
}

async function namedRoutes() {
  const routes = new Map();
  for (const face of NAMED_WEB_FONT_FACES) {
    routes.set(face.url, { bytes: await committedBytes(face) });
  }
  return routes;
}

/** A stand-in for the editor context `ed` that `main.js` builds, with the same
 *  `fontState` shape (`main.js`: provisionedFallbackKeys / inFlightFallbackKeys /
 *  retired) and just the document methods `editor_fonts.mjs` calls. */
function makeContext() {
  const calls = { registerFonts: [], registerFallbackFont: [], status: [], renders: 0 };
  let missing = [];
  const doc = {
    missingCoverage: () => missing,
    registerFonts: (bytes, lengths) => calls.registerFonts.push({ bytes, lengths }),
    registerFallbackFont: (bytes, scripts) =>
      calls.registerFallbackFont.push({ bytes, scripts }),
  };
  const ed = {
    doc,
    fontCache: new Map(),
    fontState: {
      provisionedFallbackKeys: new Set(),
      inFlightFallbackKeys: new Set(),
      retired: false,
    },
    versionPreviewHome: null,
    setStatus: (text, kind) => calls.status.push({ text, kind }),
    renderAll: async () => {
      calls.renders += 1;
    },
  };
  return {
    ed,
    calls,
    fonts: createFonts(ed),
    setMissing: (codePoints) => {
      missing = codePoints;
    },
  };
}

/** Runs `run` with: the provisioning flag set to `flag` (deleted when undefined),
 *  `fetch` replaced by a recording stub that serves only `routes`, `console.warn`
 *  captured, and `preseed` entries placed in the editor's shared byte cache.
 *  Everything is restored afterwards. */
async function scenario({ flag, routes = new Map(), preseed = [] }, run) {
  const realFetch = globalThis.fetch;
  const realWarn = console.warn;
  const previousFlag = globalThis.OPENDOC_PROVISIONED_FONTS;
  const requested = [];
  const warns = [];
  globalThis.fetch = async (url) => {
    requested.push(url);
    const route = routes.get(url);
    if (!route) throw new Error(`unexpected request: ${url}`);
    if (route.status) return { ok: false, status: route.status };
    const { bytes } = route;
    return {
      ok: true,
      arrayBuffer: async () =>
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  };
  console.warn = (...args) => warns.push(args);
  if (flag === undefined) delete globalThis.OPENDOC_PROVISIONED_FONTS;
  else globalThis.OPENDOC_PROVISIONED_FONTS = flag;
  try {
    const context = makeContext();
    for (const [url, bytes] of preseed) context.ed.fontCache.set(url, bytes);
    await run({ ...context, requested, warns });
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
    if (previousFlag === undefined) delete globalThis.OPENDOC_PROVISIONED_FONTS;
    else globalThis.OPENDOC_PROVISIONED_FONTS = previousFlag;
  }
}

const optionalNeeds = [HIRAGANA, HANGUL, HAN, EMOJI];

// ---------------------------------------------------------------------------
// Optional face NOT provisioned: skipped silently.
// ---------------------------------------------------------------------------

test("precondition: the four optional buckets are really asked for by the test document", () => {
  // Guards the tests below against passing vacuously.
  assert.deepEqual(
    fallbackKeysFor(optionalNeeds).sort(),
    ["emoji", "jp", "kr"],
    "sc is dropped when jp or kr is present, so three buckets cover the four code points",
  );
  assert.deepEqual(fallbackKeysFor([HAN]), ["sc"]);
  for (const key of ["jp", "kr", "sc", "emoji"]) {
    assert.equal(SCRIPT_FALLBACK_FONTS[key].local, false, `${key} must be optional`);
  }
});

test("an optional face the deployment has not provisioned is skipped silently", async () => {
  await scenario({ flag: undefined }, async ({ ed, calls, fonts, setMissing, requested, warns }) => {
    setMissing(optionalNeeds);
    await fonts.ensureGlyphCoverage("sample.docx");

    assert.deepEqual(requested, [], "a request was made for an unprovisioned face");
    assert.deepEqual(warns, [], "a warning was logged for a face that was only skipped");
    assert.deepEqual(calls.status, [], "a status message appeared for a skipped face");
    assert.equal(calls.registerFallbackFont.length, 0, "a missing face was registered");
    assert.equal(calls.renders, 0, "a re-render was triggered although nothing was loaded");
    assert.equal(ed.fontState.provisionedFallbackKeys.size, 0, "a skipped face was marked provisioned");
    assert.equal(ed.fontState.inFlightFallbackKeys.size, 0, "a skipped face was marked as loading");
    assert.equal(ed.fontCache.size, 0);
  });
});

test("provisionFonts reports no warnings for faces that were only skipped", async () => {
  await scenario(
    { flag: undefined, routes: await namedRoutes() },
    async ({ calls, fonts, setMissing, requested, warns }) => {
      setMissing(optionalNeeds);
      const warnings = await fonts.provisionFonts("sample.docx");

      assert.deepEqual(warnings, []);
      assert.deepEqual(warns, []);
      assert.deepEqual(calls.status, []);
      // Only the six named faces were requested; nothing optional, nothing upstream.
      assert.deepEqual(
        [...requested].sort(),
        NAMED_WEB_FONT_FACES.map((face) => face.url).sort(),
      );
    },
  );
});

test("an unprovisioned optional face is still skipped on every later edit, without noise", async () => {
  await scenario({ flag: undefined }, async ({ calls, fonts, setMissing, requested, warns }) => {
    setMissing([EMOJI]);
    for (let edit = 0; edit < 3; edit += 1) await fonts.ensureGlyphCoverage("edit");
    assert.deepEqual(requested, []);
    assert.deepEqual(warns, []);
    assert.deepEqual(calls.status, []);
  });
});

test("a skipped face is not remembered: declaring it later is honoured from the next edit", async () => {
  const face = SCRIPT_FALLBACK_FONTS.jp;
  const bytes = Uint8Array.from([1, 2, 3, 4]);
  await scenario(
    // Placed in the shared byte cache, which `fetchSharedFontBytes` serves
    // before anything else, so this exercises the editor's own flow without
    // needing the real 16 MB face.
    { flag: undefined, preseed: [[face.url, bytes]] },
    async ({ ed, calls, fonts, setMissing, requested, warns }) => {
      setMissing([HIRAGANA]);
      await fonts.ensureGlyphCoverage("before");
      assert.equal(calls.registerFallbackFont.length, 0, "registered before it was declared");

      globalThis.OPENDOC_PROVISIONED_FONTS = true; // declared AFTER the editor loaded
      await fonts.ensureGlyphCoverage("after");

      assert.equal(calls.registerFallbackFont.length, 1, "the later declaration was not honoured");
      assert.deepEqual(calls.registerFallbackFont[0].bytes, bytes);
      assert.deepEqual(calls.registerFallbackFont[0].scripts, face.scripts);
      assert.ok(ed.fontState.provisionedFallbackKeys.has("jp"));
      assert.equal(calls.renders, 1, "registering a face should re-render once");
      assert.deepEqual(requested, []);
      assert.deepEqual(warns, []);
    },
  );
});

// ---------------------------------------------------------------------------
// Optional face provisioned: requested from OUR origin; failures still reported.
// ---------------------------------------------------------------------------

test("an available optional face is registered once, and only the declared ones are touched", async () => {
  const emoji = SCRIPT_FALLBACK_FONTS.emoji;
  const bytes = Uint8Array.from([9, 8, 7]);
  await scenario(
    // Only the colour emoji face is declared; Japanese is not.
    { flag: [emoji.file], preseed: [[emoji.url, bytes]] },
    async ({ ed, calls, fonts, setMissing, requested, warns }) => {
      setMissing([HIRAGANA, EMOJI]);
      await fonts.ensureGlyphCoverage("sample.docx");
      await fonts.ensureGlyphCoverage("sample.docx"); // a second edit must not re-register

      assert.equal(calls.registerFallbackFont.length, 1);
      assert.deepEqual(calls.registerFallbackFont[0].scripts, emoji.scripts);
      assert.deepEqual([...ed.fontState.provisionedFallbackKeys], ["emoji"]);
      assert.deepEqual(requested, [], "japanese was not declared and must not be requested");
      assert.deepEqual(warns, [], "the undeclared japanese face produced noise");
      assert.deepEqual(calls.status, []);
      assert.equal(ed.fontState.inFlightFallbackKeys.size, 0);
    },
  );
});

test("an available optional face is requested from our own origin, never from upstream, and a failed download is reported", async () => {
  const emoji = SCRIPT_FALLBACK_FONTS.emoji;
  const routes = await namedRoutes();
  routes.set(emoji.url, { status: 404 });
  await scenario({ flag: true, routes }, async ({ ed, calls, fonts, setMissing, requested, warns }) => {
    setMissing([EMOJI]);
    const warnings = await fonts.provisionFonts("sample.docx");

    const optionalRequests = requested.filter((url) => !NAMED_WEB_FONT_FACES.some((f) => f.url === url));
    assert.deepEqual(optionalRequests, [emoji.url], "requested something other than its own-origin copy, exactly once");
    assert.ok(emoji.url.startsWith(FONT_ORIGIN));
    for (const url of requested) {
      assert.ok(url.startsWith(FONT_ORIGIN), `${url} is outside our own origin`);
      assert.ok(!upstreamUrls.includes(url), `${url} is an upstream URL`);
    }

    assert.deepEqual(warnings, ["emoji"], "a real download failure must still be reported");
    assert.equal(warns.length, 1);
    assert.match(String(warns[0][0]), /font emoji/);
    assert.match(String(warns[0][0]), new RegExp(emoji.file.replace(".", "\\.")));
    assert.match(String(warns[0][1]), /HTTP 404/);
    assert.equal(calls.status.length, 1);
    assert.match(calls.status[0].text, /Could not load the emoji font/);
    assert.equal(calls.status[0].kind, "error");
    assert.equal(calls.registerFallbackFont.length, 0, "a font that failed was registered");
    assert.ok(!ed.fontState.provisionedFallbackKeys.has("emoji"));
    assert.equal(ed.fontState.inFlightFallbackKeys.size, 0, "a failed face stayed marked as loading");
  });
});

test("an available optional face whose bytes fail verification is reported and not registered", async () => {
  const emoji = SCRIPT_FALLBACK_FONTS.emoji;
  const wrong = new Uint8Array(emoji.bytes).fill(0x41); // right length, wrong content
  await scenario(
    { flag: true, routes: new Map([[emoji.url, { bytes: wrong }]]) },
    async ({ ed, calls, fonts, setMissing, requested, warns }) => {
      setMissing([EMOJI]);
      await fonts.ensureGlyphCoverage("sample.docx");

      assert.deepEqual(requested, [emoji.url]);
      assert.equal(warns.length, 1);
      assert.match(String(warns[0][1]), /SHA-256 mismatch/);
      assert.equal(calls.registerFallbackFont.length, 0, "unverified bytes reached the engine");
      assert.equal(calls.status.length, 1);
      assert.match(calls.status[0].text, /Could not load the emoji font/);
      assert.equal(ed.fontCache.size, 0, "unverified bytes stayed in the cache");
      assert.equal(ed.fontState.provisionedFallbackKeys.size, 0);
    },
  );
});

// ---------------------------------------------------------------------------
// Faces committed to the repository: behaviour unchanged.
// ---------------------------------------------------------------------------

test("a committed fallback face loads and registers whatever the deployment declares", async () => {
  const hebrew = SCRIPT_FALLBACK_FONTS.hebrew;
  const real = await committedBytes(hebrew);
  for (const flag of [undefined, true, []]) {
    await scenario(
      { flag, routes: new Map([[hebrew.url, { bytes: real }]]) },
      async ({ ed, calls, fonts, setMissing, requested, warns }) => {
        setMissing([HEBREW]);
        await fonts.ensureGlyphCoverage("sample.docx");

        assert.deepEqual(requested, [hebrew.url]);
        assert.equal(calls.registerFallbackFont.length, 1);
        assert.deepEqual(calls.registerFallbackFont[0].scripts, hebrew.scripts);
        assert.deepEqual(calls.registerFallbackFont[0].bytes, real);
        assert.ok(ed.fontState.provisionedFallbackKeys.has("hebrew"));
        assert.equal(calls.renders, 1);
        assert.deepEqual(warns, []);
        assert.deepEqual(calls.status, []);
      },
    );
  }
});

test("a committed fallback face that fails is reported exactly as before", async () => {
  const thai = SCRIPT_FALLBACK_FONTS.thai;
  await scenario(
    { flag: undefined, routes: new Map([[thai.url, { status: 500 }]]) },
    async ({ ed, calls, fonts, setMissing, requested, warns }) => {
      setMissing([THAI]);
      await fonts.ensureGlyphCoverage("sample.docx");

      assert.deepEqual(requested, [thai.url]);
      assert.equal(warns.length, 1);
      assert.match(String(warns[0][0]), /font thai/);
      assert.match(String(warns[0][1]), /HTTP 500/);
      assert.equal(calls.status.length, 1);
      assert.match(calls.status[0].text, /Could not load the thai font/);
      assert.equal(calls.status[0].kind, "error");
      assert.equal(calls.registerFallbackFont.length, 0);
      assert.equal(ed.fontState.inFlightFallbackKeys.size, 0);
    },
  );
});

test("committed and unprovisioned optional faces together: the committed one loads, the optional one is skipped silently", async () => {
  const hebrew = SCRIPT_FALLBACK_FONTS.hebrew;
  const real = await committedBytes(hebrew);
  await scenario(
    { flag: undefined, routes: new Map([[hebrew.url, { bytes: real }]]) },
    async ({ ed, calls, fonts, setMissing, requested, warns }) => {
      setMissing([HEBREW, HIRAGANA, EMOJI]);
      await fonts.ensureGlyphCoverage("sample.docx");

      assert.deepEqual(requested, [hebrew.url]);
      assert.equal(calls.registerFallbackFont.length, 1);
      assert.deepEqual([...ed.fontState.provisionedFallbackKeys], ["hebrew"]);
      assert.deepEqual(warns, []);
      assert.deepEqual(calls.status, []);
    },
  );
});

test("the named families load and register as before, and one that fails is reported while the rest still register", async () => {
  await scenario({ flag: undefined, routes: await namedRoutes() }, async ({ ed, calls, fonts, requested, warns }) => {
    const warnings = await fonts.provisionFonts("sample.docx");
    assert.deepEqual(warnings, []);
    assert.equal(calls.registerFonts.length, 1);
    assert.equal(calls.registerFonts[0].lengths.length, NAMED_WEB_FONT_FACES.length);
    assert.deepEqual(
      calls.registerFonts[0].lengths,
      NAMED_WEB_FONT_FACES.map((face) => face.bytes),
    );
    assert.equal(ed.fontCache.size, 0, "the JS byte cache was not released after registering");
    assert.equal(requested.length, NAMED_WEB_FONT_FACES.length);
    assert.deepEqual(warns, []);
  });

  const broken = NAMED_WEB_FONT_FACES[0];
  const routes = await namedRoutes();
  routes.set(broken.url, { status: 503 });
  await scenario({ flag: undefined, routes }, async ({ calls, fonts, warns }) => {
    const warnings = await fonts.provisionFonts("sample.docx");
    assert.deepEqual(warnings, [broken.family]);
    assert.equal(warns.length, 1);
    assert.match(String(warns[0][0]), new RegExp(`font ${broken.family}`));
    assert.equal(calls.registerFonts.length, 1);
    assert.equal(calls.registerFonts[0].lengths.length, NAMED_WEB_FONT_FACES.length - 1);
  });
});
