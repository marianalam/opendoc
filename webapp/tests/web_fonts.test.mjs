import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  FONT_ORIGIN,
  NAMED_WEB_FONT_FACES,
  SCRIPT_FALLBACK_FONTS,
  allManifestFaces,
  eagerBytes,
  fallbackKeysFor,
  fetchFontBytes,
  fetchSharedFontBytes,
  isAvailable,
  localUrlFor,
  packFontBytes,
  primaryUrlFor,
  selfHostingBytes,
} from "../src/web_fonts.mjs";

const REPO = new URL("../../", import.meta.url);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// ---------------------------------------------------------------------------
// Origin. `109` HF-176.
//
// Every document font used to be fetched from `cdn.jsdelivr.net`, and the test
// that used to live here *asserted* that — so the guard pinned the defect in
// place and a reviewer reading it would have concluded the CDN was intentional.
// It was: `tests/chrome_fonts.test.mjs` bans `fonts.googleapis.com` and
// `fonts.gstatic.com` for the editor chrome on local-first grounds, and the same
// reasoning applies with more force to the faces a *document's own text* needs.
// ---------------------------------------------------------------------------

test("every COMMITTED document font is served from our own origin, never a third party", () => {
  const faces = allManifestFaces().filter((face) => face.local);
  // 19 since the network Noto Sans Symbols 2 face was removed (HF-415): the
  // engine bundles the subset that draws those blocks.
  assert.ok(faces.length >= 19, `only ${faces.length} committed faces found`);
  for (const face of faces) {
    assert.equal(
      face.url,
      localUrlFor(face),
      `${face.key}: primary URL is not this origin's copy of ${face.file}`,
    );
    assert.ok(
      face.url.startsWith(FONT_ORIGIN),
      `${face.key}: ${face.url} is outside FONT_ORIGIN (${FONT_ORIGIN})`,
    );
    // The hosts the chrome guard bans, plus the CDN this row removed. A
    // document must never need any of them to draw text in these scripts.
    assert.doesNotMatch(
      face.url,
      /fonts\.(?:googleapis|gstatic)\.com|cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com/,
      `${face.key}: primary URL reaches a third-party host`,
    );
  }
});

// A face this repository does not contain is OPTIONAL. Its `url` is STILL our own
// origin, never the third-party address, whatever the deployment declares.
// Whether it may be requested at all is `isAvailable`'s question, below.
const THIRD_PARTY =
  /fonts\.(?:googleapis|gstatic)\.com|cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com/;

test("every face's url is this origin's copy, whether or not the deployment provisioned it", () => {
  const previous = globalThis.OPENDOC_PROVISIONED_FONTS;
  try {
    for (const declared of [undefined, true, [], ["Noto-COLRv1.ttf"]]) {
      if (declared === undefined) delete globalThis.OPENDOC_PROVISIONED_FONTS;
      else globalThis.OPENDOC_PROVISIONED_FONTS = declared;
      for (const face of allManifestFaces()) {
        assert.equal(face.url, localUrlFor(face), `${face.key}: url is not our origin's copy`);
        assert.equal(primaryUrlFor(face), localUrlFor(face), `${face.key}: primaryUrlFor left our origin`);
        assert.ok(face.url.startsWith(FONT_ORIGIN), `${face.key}: ${face.url} is outside FONT_ORIGIN`);
        assert.doesNotMatch(face.url, THIRD_PARTY, `${face.key}: url reaches a third-party host`);
      }
    }
  } finally {
    if (previous === undefined) delete globalThis.OPENDOC_PROVISIONED_FONTS;
    else globalThis.OPENDOC_PROVISIONED_FONTS = previous;
  }
});

test("primaryUrlFor ignores the old `mirror` field", () => {
  assert.equal(
    primaryUrlFor({ file: "x.ttf", mirror: "https://cdn.jsdelivr.net/x.ttf" }),
    new URL("x.ttf", FONT_ORIGIN).href,
  );
});

// The honest half: an optional face is skipped, not 404'd and not fetched from
// upstream, unless the deployment says it has it. The flag is read when
// `isAvailable` is CALLED, so declaring it after this module was imported works.
test("isAvailable: committed faces always, optional faces only when declared, read at call time", () => {
  const previous = globalThis.OPENDOC_PROVISIONED_FONTS;
  const committed = allManifestFaces().filter((face) => face.local);
  const optional = allManifestFaces().filter((face) => !face.local);
  assert.equal(optional.length, 4);
  const expectOptional = (want, why) => {
    for (const face of optional) assert.equal(isAvailable(face), want, `${face.key}: ${why}`);
  };
  try {
    delete globalThis.OPENDOC_PROVISIONED_FONTS;
    for (const face of committed) assert.equal(isAvailable(face), true, `${face.key} is committed`);
    expectOptional(false, "undeclared must be unavailable (the default)");

    // Declared AFTER the module graph was imported: honoured at once.
    globalThis.OPENDOC_PROVISIONED_FONTS = true;
    expectOptional(true, "declared true");

    // A filename list, so a partial provisioning stays honest.
    globalThis.OPENDOC_PROVISIONED_FONTS = ["Noto-COLRv1.ttf"];
    assert.equal(isAvailable(SCRIPT_FALLBACK_FONTS.emoji), true);
    assert.equal(isAvailable(SCRIPT_FALLBACK_FONTS.sc), false, "absent from the declared list");
    assert.equal(isAvailable(SCRIPT_FALLBACK_FONTS.jp), false);
    assert.equal(isAvailable(SCRIPT_FALLBACK_FONTS.kr), false);
    assert.equal(isAvailable(NAMED_WEB_FONT_FACES[0]), true, "a committed face is unaffected");

    globalThis.OPENDOC_PROVISIONED_FONTS = [];
    expectOptional(false, "empty list");

    // Only `true` or an array counts.
    for (const junk of [false, "yes", 1, null, {}]) {
      globalThis.OPENDOC_PROVISIONED_FONTS = junk;
      expectOptional(false, `${JSON.stringify(junk)} must not count as provisioned`);
      for (const face of committed) assert.equal(isAvailable(face), true);
    }

    // And withdrawn again: nothing was remembered.
    globalThis.OPENDOC_PROVISIONED_FONTS = true;
    expectOptional(true, "declared true");
    delete globalThis.OPENDOC_PROVISIONED_FONTS;
    expectOptional(false, "the earlier declaration was remembered");
  } finally {
    if (previous === undefined) delete globalThis.OPENDOC_PROVISIONED_FONTS;
    else globalThis.OPENDOC_PROVISIONED_FONTS = previous;
  }
});

test("an optional face declares a commit-pinned upstream; a committed one declares none", () => {
  for (const face of allManifestFaces()) {
    assert.equal(
      face.mirror,
      undefined,
      `${face.key} still carries the old \`mirror\` field`,
    );
    if (face.local) {
      assert.equal(
        face.upstream,
        null,
        `${face.key} is committed, so it must not carry an upstream — a committed face \
that silently falls back to a third party is the defect wearing a disguise`,
      );
      continue;
    }
    assert.match(
      face.upstream,
      /^https:\/\/cdn\.jsdelivr\.net\/gh\/(notofonts|google\/fonts|googlefonts\/noto-emoji)/,
      `${face.key} does not come from a known upstream`,
    );
    assert.match(
      face.upstream,
      /@[0-9a-f]{40}\//,
      `${face.key}'s upstream is not pinned to a commit`,
    );
    assert.doesNotMatch(face.upstream, /@main|@latest/);
  }
});

// ---------------------------------------------------------------------------
// Integrity. Pinning a URL fixes which revision is asked for; it says nothing
// about what bytes come back. Before this there was no check anywhere.
// ---------------------------------------------------------------------------

test("every face declares an exact byte count and a SHA-256", () => {
  for (const face of allManifestFaces()) {
    assert.ok(
      Number.isInteger(face.bytes) && face.bytes > 0,
      `${face.key} declares no byte count`,
    );
    assert.match(
      face.sha256,
      /^[0-9a-f]{64}$/,
      `${face.key} declares no SHA-256`,
    );
  }
});

test("every committed face is on disk and matches its declared bytes and hash", async () => {
  const committed = allManifestFaces().filter((face) => face.local);
  assert.ok(committed.length >= 14, "the committed set shrank unexpectedly");
  for (const face of committed) {
    const path = new URL(`webapp/assets/fonts/script/${face.file}`, REPO);
    const bytes = await readFile(path);
    assert.equal(
      bytes.length,
      face.bytes,
      `${face.file}: on-disk size disagrees with the manifest`,
    );
    assert.equal(
      sha256(bytes),
      face.sha256,
      `${face.file}: on-disk SHA-256 disagrees with the manifest`,
    );
    // A real OpenType/TrueType file, not an HTML error page a CDN returned.
    const tag = bytes.subarray(0, 4);
    const sfnt = tag.toString("ascii") === "OTTO" || tag.readUInt32BE(0) === 0x00010000;
    assert.ok(sfnt, `${face.file} is not an sfnt font file`);
  }
});

test("fetchFontBytes refuses bytes whose hash does not match the manifest", async () => {
  const face = SCRIPT_FALLBACK_FONTS.hebrew;
  const wrong = new Uint8Array(face.bytes).fill(0x41);
  const fakeFetch = async () => ({
    ok: true,
    arrayBuffer: async () => wrong.buffer,
  });
  await assert.rejects(
    () => fetchFontBytes(face.url, new Map(), fakeFetch),
    /SHA-256 mismatch/,
    "unverified font bytes reached the caller",
  );
});

test("fetchFontBytes refuses a truncated download before hashing it", async () => {
  const face = SCRIPT_FALLBACK_FONTS.hebrew;
  const short = new Uint8Array(16).fill(0x41);
  const fakeFetch = async () => ({
    ok: true,
    arrayBuffer: async () => short.buffer,
  });
  await assert.rejects(
    () => fetchFontBytes(face.url, new Map(), fakeFetch),
    /expected \d+ bytes, got 16/,
  );
});

// Runs `fn` with `OPENDOC_PROVISIONED_FONTS` set to `declared` (or deleted when
// `undefined`) and restores the previous value afterwards.
async function withProvisioned(declared, fn) {
  const previous = globalThis.OPENDOC_PROVISIONED_FONTS;
  try {
    if (declared === undefined) delete globalThis.OPENDOC_PROVISIONED_FONTS;
    else globalThis.OPENDOC_PROVISIONED_FONTS = declared;
    await fn();
  } finally {
    if (previous === undefined) delete globalThis.OPENDOC_PROVISIONED_FONTS;
    else globalThis.OPENDOC_PROVISIONED_FONTS = previous;
  }
}

// The editor asks our own origin exactly ONCE per face. A failure is an error to
// report, never a reason to try a third party: there is no second candidate.
// (Optional faces are requested here only because the test declares them
// provisioned; the unprovisioned case is covered under "Refusal".)
test("a face is requested once, from our own origin, and a failure never falls back", () =>
  withProvisioned(true, async () => {
    for (const face of allManifestFaces()) {
      const asked = [];
      const fakeFetch = async (url) => {
        asked.push(url);
        throw new Error("unreachable");
      };
      await assert.rejects(
        () => fetchFontBytes(face.url, new Map(), fakeFetch),
        /unreachable/,
      );
      assert.deepEqual(
        asked,
        [face.url],
        `${face.key}: asked for something other than its own-origin url, exactly once`,
      );
    }
  }));

test("an HTTP error is propagated, asked once, and caches nothing", () =>
  withProvisioned(true, async () => {
    const face = SCRIPT_FALLBACK_FONTS.emoji;
    const asked = [];
    const cache = new Map();
    const fakeFetch = async (url) => {
      asked.push(url);
      return { ok: false, status: 404 };
    };
    await assert.rejects(() => fetchFontBytes(face.url, cache, fakeFetch), /HTTP 404/);
    assert.deepEqual(asked, [face.url]);
    assert.equal(cache.size, 0);
  }));

test("an optional face's bytes are verified exactly like a committed face's", () =>
  withProvisioned(true, async () => {
    const face = SCRIPT_FALLBACK_FONTS.emoji;
    const cache = new Map();
    const asked = [];
    // Right length, wrong content: it must fail the hash, not slip through
    // because the face is optional.
    const wrong = new Uint8Array(face.bytes).fill(0x41);
    const fakeFetch = async (url) => {
      asked.push(url);
      return { ok: true, arrayBuffer: async () => wrong.buffer };
    };
    await assert.rejects(
      () => fetchFontBytes(face.url, cache, fakeFetch),
      /SHA-256 mismatch/,
    );
    assert.deepEqual(asked, [face.url]);
    assert.equal(cache.size, 0, "unverified bytes were cached");
  }));

// ---------------------------------------------------------------------------
// Refusal. The editor only ever fetches the manifest's own-origin URLs. An
// `upstream` URL, or any URL the manifest does not know, is refused BEFORE a
// request is made. Each test below fails the moment `fetchFontBytes` calls
// either the injected fetch or the real global one.
// ---------------------------------------------------------------------------

const neverFetch = () => {
  throw new Error("a request was made, and none should have been");
};

async function withGlobalFetchTripwire(fn) {
  const real = globalThis.fetch;
  let touched = 0;
  globalThis.fetch = (...args) => {
    touched += 1;
    return neverFetch(...args);
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(touched, 0, "the global fetch was called");
}

test("fetchFontBytes refuses every upstream URL by name, without a request", async () => {
  const optional = allManifestFaces().filter((face) => !face.local);
  assert.equal(optional.length, 4);
  await withGlobalFetchTripwire(async () => {
    for (const face of optional) {
      const cache = new Map();
      const asked = [];
      const fakeFetch = async (url) => {
        asked.push(url);
        return neverFetch();
      };
      await assert.rejects(
        () => fetchFontBytes(face.upstream, cache, fakeFetch),
        /third-party \(upstream\)/,
        `${face.key}: upstream URL was not refused by name`,
      );
      // And with the DEFAULT fetch, i.e. the real global one:
      await assert.rejects(
        () => fetchFontBytes(face.upstream, cache),
        /third-party \(upstream\)/,
      );
      assert.deepEqual(asked, [], `${face.key}: a request was made for upstream`);
      assert.equal(cache.size, 0);
    }
  });
});

test("fetchFontBytes refuses a URL the manifest does not know, without a request", async () => {
  const face = SCRIPT_FALLBACK_FONTS.thai;
  const unknown = [
    "https://fonts.invalid/a.ttf",
    "https://cdn.jsdelivr.net/gh/notofonts/noto-cjk@main/Sans/OTF/Japanese/NotoSansCJKjp-Regular.otf",
    new URL("not-in-the-manifest.ttf", FONT_ORIGIN).href, // our origin, unknown file
    `${face.url}?v=2`, // a query-string variant of a real face
    `${face.url}#x`,
    face.file, // the bare relative name
    "",
    undefined,
    null,
  ];
  await withGlobalFetchTripwire(async () => {
    for (const url of unknown) {
      const cache = new Map();
      const asked = [];
      const fakeFetch = async (u) => {
        asked.push(u);
        return neverFetch();
      };
      await assert.rejects(
        () => fetchFontBytes(url, cache, fakeFetch),
        /not a font URL of this origin's manifest/,
        `${String(url)} was not refused`,
      );
      assert.deepEqual(asked, [], `${String(url)}: a request was made`);
      assert.equal(cache.size, 0);
    }
  });
});

test("a cache entry cannot smuggle in a URL the manifest does not know", async () => {
  const url = "https://fonts.invalid/a.ttf";
  const cache = new Map([[url, Uint8Array.from([1, 2, 3])]]);
  await assert.rejects(
    () => fetchFontBytes(url, cache, neverFetch),
    /not a font URL of this origin's manifest/,
  );
});

test("fetchSharedFontBytes refuses an upstream URL and leaves no cache entry behind", async () => {
  await withGlobalFetchTripwire(async () => {
    for (const face of allManifestFaces().filter((f) => !f.local)) {
      const cache = new Map();
      await assert.rejects(
        () => fetchSharedFontBytes(face.upstream, cache),
        /third-party \(upstream\)/,
      );
      assert.equal(cache.size, 0, `${face.key}: a rejected entry stayed in the cache`);
    }
  });
});

// ---------------------------------------------------------------------------
// Availability, the second line of defence. `editor_fonts.mjs` asks
// `isAvailable` first; `fetchFontBytes` asks it again, so no consumer can make
// a request for an optional face the deployment does not have (a guaranteed
// 404). The check comes BEFORE the cache and BEFORE any request.
// ---------------------------------------------------------------------------

test("fetchFontBytes refuses an unprovisioned optional face before the cache and before any request", () =>
  withProvisioned(undefined, async () => {
    const optional = allManifestFaces().filter((face) => !face.local);
    assert.equal(optional.length, 4);
    await withGlobalFetchTripwire(async () => {
      for (const face of optional) {
        const seeded = Uint8Array.from([1, 2, 3]);
        // A cache that ALREADY holds this url must not bypass the check either.
        for (const cache of [new Map(), new Map([[face.url, seeded]])]) {
          const asked = [];
          const fakeFetch = async (url) => {
            asked.push(url);
            return neverFetch();
          };
          await assert.rejects(
            () => fetchFontBytes(face.url, cache, fakeFetch),
            /optional face not provisioned/,
            `${face.key}: an unprovisioned optional face was not refused`,
          );
          // And with the DEFAULT fetch, i.e. the real global one:
          await assert.rejects(
            () => fetchFontBytes(face.url, cache),
            /optional face not provisioned/,
          );
          assert.deepEqual(asked, [], `${face.key}: a request was made`);
          assert.equal(cache.get(face.url), cache.size ? seeded : undefined);
        }
      }
    });
  }));

test("a partial declaration opens only the faces it names", () =>
  withProvisioned([SCRIPT_FALLBACK_FONTS.emoji.file], async () => {
    for (const key of ["jp", "kr", "sc"]) {
      const asked = [];
      const fakeFetch = async (url) => {
        asked.push(url);
        return neverFetch();
      };
      await assert.rejects(
        () => fetchFontBytes(SCRIPT_FALLBACK_FONTS[key].url, new Map(), fakeFetch),
        /optional face not provisioned/,
        `${key} is absent from the declared list`,
      );
      assert.deepEqual(asked, [], `${key}: a request was made`);
    }
    // The declared one gets past the gate: the request IS made (once, to our
    // origin) and then the wrong bytes fail the hash, proving the gate opened.
    const face = SCRIPT_FALLBACK_FONTS.emoji;
    const asked = [];
    const wrong = new Uint8Array(face.bytes).fill(0x41);
    const fakeFetch = async (url) => {
      asked.push(url);
      return { ok: true, arrayBuffer: async () => wrong.buffer };
    };
    await assert.rejects(
      () => fetchFontBytes(face.url, new Map(), fakeFetch),
      /SHA-256 mismatch/,
    );
    assert.deepEqual(asked, [face.url]);
  }));

test("fetchFontBytes reads availability at call time, so a later declaration is honoured and a withdrawn one is not", async () => {
  const face = SCRIPT_FALLBACK_FONTS.sc;
  const attempt = async (cache = new Map()) => {
    const asked = [];
    const wrong = new Uint8Array(face.bytes).fill(0x41);
    const fakeFetch = async (url) => {
      asked.push(url);
      return { ok: true, arrayBuffer: async () => wrong.buffer };
    };
    const outcome = await fetchFontBytes(face.url, cache, fakeFetch).then(
      () => "accepted",
      (error) => error.message,
    );
    return { asked, outcome };
  };
  await withProvisioned(undefined, async () => {
    const before = await attempt();
    assert.match(before.outcome, /optional face not provisioned/);
    assert.deepEqual(before.asked, []);

    globalThis.OPENDOC_PROVISIONED_FONTS = true; // declared AFTER import
    const during = await attempt();
    assert.match(during.outcome, /SHA-256 mismatch/, "the declaration was not honoured");
    assert.deepEqual(during.asked, [face.url]);

    delete globalThis.OPENDOC_PROVISIONED_FONTS; // withdrawn again
    // Even a warm cache must not serve it once the declaration is gone.
    const after = await attempt(new Map([[face.url, Uint8Array.from([9])]]));
    assert.match(after.outcome, /optional face not provisioned/, "the earlier declaration was remembered");
    assert.deepEqual(after.asked, []);
  });
});

test("committed faces are requested whatever the deployment declares", () =>
  withProvisioned(undefined, async () => {
    for (const face of allManifestFaces().filter((f) => f.local)) {
      const asked = [];
      const fakeFetch = async (url) => {
        asked.push(url);
        return { ok: false, status: 500 };
      };
      await assert.rejects(() => fetchFontBytes(face.url, new Map(), fakeFetch), /HTTP 500/);
      assert.deepEqual(asked, [face.url], `${face.key}: a committed face was refused`);
    }
  }));

test("fetchSharedFontBytes refuses an unprovisioned optional face and leaves no cache entry behind", () =>
  withProvisioned(undefined, () =>
    withGlobalFetchTripwire(async () => {
      for (const face of allManifestFaces().filter((f) => !f.local)) {
        const cache = new Map();
        await assert.rejects(
          () => fetchSharedFontBytes(face.url, cache),
          /optional face not provisioned/,
        );
        assert.equal(cache.size, 0, `${face.key}: a rejected entry stayed in the cache`);
      }
    }),
  ));

// ---------------------------------------------------------------------------
// Repository hygiene: the mirrored faces are 51.8 MB and must not be committable
// by accident. The brief for this work named exactly this risk — "a font binary
// added by a blanket add is exactly the kind of thing nobody notices".
// ---------------------------------------------------------------------------

test("every mirrored face is named in .gitignore and no committed face is", async () => {
  const ignore = await readFile(new URL(".gitignore", REPO), "utf8");
  const lines = new Set(
    ignore
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#")),
  );
  for (const face of allManifestFaces()) {
    const entry = `/webapp/assets/fonts/script/${face.file}`;
    if (face.local) {
      assert.ok(
        !lines.has(entry),
        `${face.file} is committed but .gitignore excludes it`,
      );
    } else {
      assert.ok(
        lines.has(entry),
        `${face.file} is ${face.bytes} bytes and not committed, but .gitignore does \
not name it — a blanket \`git add\` would commit it`,
      );
    }
  }
});

test("the self-hosting byte totals are derived, not typed", () => {
  const derived = selfHostingBytes();
  let committed = 0;
  let mirrored = 0;
  for (const face of allManifestFaces()) {
    if (face.local) committed += face.bytes;
    else mirrored += face.bytes;
  }
  assert.equal(derived.committed, committed);
  assert.equal(derived.mirrored, mirrored);
  assert.equal(derived.total, committed + mirrored);
  // A ceiling, so growth in what every clone carries is a decision somebody
  // makes rather than a drift nobody measures. 11.66 MiB today: the 14 small
  // script faces plus the 6 named Latin variable faces.
  assert.ok(
    derived.committed < 13 * 1024 * 1024,
    `the committed font set has grown to ${derived.committed} B. That is repository \
weight on every clone for ever — raise this ceiling deliberately, with the owner's \
font-provisioning decision in hand, or mirror the new face instead`,
  );
});

// What a reader waits on, as a ratchet.
//
// The committed-bytes ceiling above answers "how heavy is a clone". It cannot
// answer the question the owner asked — "does a reader actually need 9.28 MB
// before they can work" — because a face can be committed and never fetched
// (the 14 small script faces are coverage-driven and most documents ask for
// none of them). This is the other number: the bytes EVERY reader transfers on
// EVERY editor load, whatever their document contains.
//
// Measured in Chromium on 2026-10-06, the default editor page transfers
// 74.14 MB in total. These six faces are 9.28 MB of it, the coverage-driven CJK
// and colour-emoji buckets are 31.40 MB, and the engine is 26.07 MB. So this is
// a ceiling on the one part of that which is paid unconditionally — and the
// reason a ceiling is the right instrument rather than a smaller set is in
// `NAMED_WEB_FONT_FACES`'s own comment: there is no engine seam that can tell
// whether the open document names one of these three families, so a deferral
// would have to guess, and guessing wrong renders a document in the wrong face
// and says nothing.
test("the eagerly-fetched bytes are derived, and capped", () => {
  assert.equal(
    eagerBytes(),
    NAMED_WEB_FONT_FACES.reduce((sum, face) => sum + face.bytes, 0),
  );
  // 9.28 MB today. A seventh eager face, or a bigger build of one of the six,
  // is a decision about what every reader waits for — not a diff.
  assert.ok(
    eagerBytes() <= 9_727_000,
    `the eager set has grown to ${eagerBytes()} B — that is what EVERY reader \
transfers on EVERY editor load before the editor has finished settling, whatever \
their document contains. Make it coverage- or demand-driven like \
SCRIPT_FALLBACK_FONTS, or raise this ceiling deliberately with the measurement \
that justifies it`,
  );
  // And the eager set must stay a strict subset of the committed set: a
  // mirrored eager face would cost a third-party round trip on every load.
  assert.ok(eagerBytes() < selfHostingBytes().committed);
});

// The design rule behind which faces are committed and which are mirrored, as
// an assertion rather than as a paragraph of prose that can go stale.
test("every eagerly-fetched face is committed; only coverage-driven ones may be mirrored", () => {
  for (const face of NAMED_WEB_FONT_FACES) {
    assert.equal(
      face.local,
      true,
      `${face.family}/${face.style} is fetched before the first paint on EVERY editor \
load, so mirroring it costs a 404 against our origin plus a third-party round trip \
every time, for every reader, whatever script their document is in`,
    );
  }
  const mirrored = Object.entries(SCRIPT_FALLBACK_FONTS)
    .filter(([, font]) => !font.local)
    .map(([key]) => key)
    .sort();
  // Only the four genuinely large faces. If a small one appears here, it should
  // have been committed instead.
  assert.deepEqual(mirrored, ["emoji", "jp", "kr", "sc"]);
  for (const key of mirrored) {
    assert.ok(
      SCRIPT_FALLBACK_FONTS[key].bytes > 4 * 1024 * 1024,
      `${key} is mirrored but only ${SCRIPT_FALLBACK_FONTS[key].bytes} B — commit it`,
    );
  }
});

// ---------------------------------------------------------------------------
// Coverage routing. Unchanged behaviour, kept because each case is a real
// regression that was reported.
// ---------------------------------------------------------------------------

test("Roboto and Noto families are the named, eagerly provisioned faces", () => {
  assert.deepEqual(
    [...new Set(NAMED_WEB_FONT_FACES.map((face) => face.family))],
    ["Roboto", "Noto Sans", "Noto Serif"],
  );
  assert.equal(NAMED_WEB_FONT_FACES.length, 6);
  for (const face of NAMED_WEB_FONT_FACES) {
    assert.match(face.file, /\.ttf$/);
  }
});

test("script fallback routing is coverage-driven and coalesces Han", () => {
  assert.deepEqual(fallbackKeysFor([0x0041]), []);
  assert.deepEqual(fallbackKeysFor([0x65e5, 0x3042, 0x4e2d]), ["jp"]);
  assert.deepEqual(fallbackKeysFor([0xd55c, 0x4e2d]), ["kr"]);
  assert.deepEqual(fallbackKeysFor([0x0627, 0x0915, 0x05d0, 0x0e01]), [
    "arabic",
    "devanagari",
    "hebrew",
    "thai",
  ]);
});

// Regression: only Devanagari was covered among the Indic scripts, so a
// document mixing Hindi with e.g. Bengali or Tamil (as the sample.docx
// fixture does) silently tofu'd every non-Devanagari Indic run.
test("every common Indic script has its own fallback bucket, not just Devanagari", () => {
  assert.deepEqual(
    fallbackKeysFor([
      0x0995, // Bengali KA
      0x0a15, // Gurmukhi KA
      0x0a95, // Gujarati KA
      0x0b15, // Oriya KA
      0x0b95, // Tamil UU (first letter after vowels)
      0x0c15, // Telugu KA
      0x0c95, // Kannada KA
      0x0d15, // Malayalam KA
      0x0d9a, // Sinhala KAYANNA
    ]),
    [
      "bengali",
      "gurmukhi",
      "gujarati",
      "oriya",
      "tamil",
      "telugu",
      "kannada",
      "malayalam",
      "sinhala",
    ],
  );
});

// Geometric Shapes, Miscellaneous Symbols and Dingbats (U+25A0–27BF) are drawn
// by the Noto Sans Symbols 2 subset the ENGINE bundles, offline. The 671 KB
// network face this table once served for them was removed by owner decision
// (2026-11-01, docs/109 HF-415): no bucket may route these blocks to a fetch, and
// no manifest entry may come back for them.
test("checkbox/dingbat symbols need no network face: the bundled subset draws them", () => {
  assert.deepEqual(
    fallbackKeysFor([
      0x25a1, // □ WHITE SQUARE — the sample fixture's table "Result" column
      0x2610, // ☐ BALLOT BOX — unchecked sample checklist rows
      0x2612, // ☒ BALLOT BOX WITH X — checked sample checklist rows
      0x2713, // ✓ CHECK MARK
      0x27bf, // ➿ the last scalar of Dingbats
    ]),
    [],
  );
  assert.equal(SCRIPT_FALLBACK_FONTS.symbols, undefined);
  assert.ok(
    !allManifestFaces().some((face) => /Symbols2/i.test(face.file)),
    "a Noto Sans Symbols 2 face is back in the web-font manifest",
  );
});

// Pictographic emoji are ordinary document content — a .docx authored anywhere
// else can carry 😀 in a heading — so they must resolve to a covering face like
// any other script. Before the `emoji` bucket existed every one of these scalars
// mapped to no font and painted as a notdef box, whatever produced the document.
test("pictographic emoji use the pinned color emoji face", () => {
  assert.deepEqual(
    fallbackKeysFor([
      0x1f600, // 😀 GRINNING FACE — Emoticons
      0x1f525, // 🔥 FIRE — Misc Symbols and Pictographs
      0x1f680, // 🚀 ROCKET — Transport and Map
      0x1f9ea, // 🧪 TEST TUBE — Supplemental Symbols and Pictographs
      0x1fa79, // 🩹 ADHESIVE BANDAGE — Extended-A
      0x1f1ee, // 🇮 REGIONAL INDICATOR I — flag pairs
    ]),
    ["emoji"],
  );
  assert.deepEqual(SCRIPT_FALLBACK_FONTS.emoji.scripts, ["Zyyy", "Latn", "Zinh"]);
  // COLRv1, not CBDT: the same official Noto Color Emoji, 4.99 MB of vector
  // paint graphs (2.47 MB brotli) instead of 10.87 MB of PNG strikes (9.24 MB
  // brotli), and resolution-independent at every zoom. The engine renders
  // either, so only this file decides which one a reader downloads.
  assert.match(SCRIPT_FALLBACK_FONTS.emoji.file, /^Noto-COLRv1\.ttf$/);
});

// An emoji-presentation sequence asks for the COLOUR face, not the monochrome
// dingbat. U+2764 alone is a dingbat by Unicode default and needs no fetch (the
// bundled symbol subset draws it); U+2764 U+FE0F is a red heart. Reading only the base scalar painted
// the heart grey and never asked for a colour face at all — which is exactly
// what was reported.
test("a variation selector or ZWJ routes a sequence to the colour emoji face", () => {
  assert.deepEqual(fallbackKeysFor([0x2764, 0xfe0f]), ["emoji"]);
  assert.deepEqual(fallbackKeysFor([0x1f469, 0x200d, 0x1f4bb]), ["emoji"]);
  assert.deepEqual(fallbackKeysFor([0x2764]), []);
});

// The monochrome symbol blocks must not be swallowed by the emoji bucket:
// ☐/☒ checklist markers sit at U+2610/U+2612, immediately below the emoji
// ranges, and asking for the 5 MB colour face for a checkbox is the bug.
test("monochrome symbol blocks never resolve to the colour emoji face", () => {
  assert.deepEqual(fallbackKeysFor([0x2610, 0x2612, 0x25a1, 0x2764]), []);
});

test("every script fallback bucket declares the scripts it covers", () => {
  for (const [key, font] of Object.entries(SCRIPT_FALLBACK_FONTS)) {
    assert.ok(font.scripts.length > 0, `${key} declares no scripts`);
  }
});

test("verified bytes are accepted once, then served from the cache", async () => {
  // A COMMITTED face with its REAL bytes read from disk, so the size and SHA-256
  // check is the genuine one and not stubbed. The request goes to our own origin
  // exactly once; the second call is a cache hit.
  const face = SCRIPT_FALLBACK_FONTS.thai;
  const real = await readFile(
    new URL(`webapp/assets/fonts/script/${face.file}`, REPO),
  );
  const cache = new Map();
  const asked = [];
  const fakeFetch = async (url) => {
    asked.push(url);
    return {
      ok: true,
      arrayBuffer: async () =>
        real.buffer.slice(real.byteOffset, real.byteOffset + real.byteLength),
    };
  };
  const first = await fetchFontBytes(face.url, cache, fakeFetch);
  const second = await fetchFontBytes(face.url, cache, fakeFetch);
  assert.deepEqual(asked, [face.url]);
  assert.equal(first, second);
  assert.equal(sha256(first), face.sha256);
});

test("blobs pack without loss", () => {
  const packed = packFontBytes([Uint8Array.from([1, 2, 3]), Uint8Array.from([4, 5])]);
  assert.deepEqual(packed.lengths, [3, 2]);
  assert.deepEqual([...packed.bytes], [1, 2, 3, 4, 5]);
});
