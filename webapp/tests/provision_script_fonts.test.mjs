// `tools/provision-script-fonts.mjs` is the one place allowed to contact the
// third-party `upstream` address of an optional font face; the editor itself
// never does (see `web_fonts.mjs`). These tests pin that the tool reads the
// manifest's `upstream` field (formerly `mirror`), verifies before it writes,
// and never touches the network or the repository's `assets/` directory: `fetch`
// is replaced and every write goes to a throwaway directory.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { download } from "../tools/provision-script-fonts.mjs";
import { allManifestFaces } from "../src/web_fonts.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Runs `body(dest, calls)` with `fetch` replaced by `respond(url)` and a fresh
 *  temporary destination directory (a `file:` URL ending in `/`). */
async function withStub(respond, body) {
  const realFetch = globalThis.fetch;
  const dir = await mkdtemp(join(tmpdir(), "opendoc-provision-"));
  const calls = [];
  globalThis.fetch = async (url, ...rest) => {
    calls.push({ url, rest });
    return respond(url);
  };
  try {
    await body(pathToFileURL(`${dir}/`), calls, dir);
  } finally {
    globalThis.fetch = realFetch;
    await rm(dir, { recursive: true, force: true });
  }
}

const bodyOf = (bytes) => ({
  ok: true,
  status: 200,
  arrayBuffer: async () =>
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
});

const syntheticFace = (bytes, extra = {}) => ({
  file: "Synthetic-Regular.ttf",
  bytes: bytes.length,
  sha256: sha256(bytes),
  local: false,
  upstream: "https://upstream.example/Synthetic-Regular.ttf",
  ...extra,
});

test("download requests the face's `upstream` URL, verifies, then writes", async () => {
  const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const face = syntheticFace(payload);
  await withStub(
    () => bodyOf(payload),
    async (dest, calls, dir) => {
      const written = await download(face, dest);
      assert.equal(written, payload.length);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, face.upstream);
      const onDisk = await readFile(join(dir, face.file));
      assert.deepEqual(new Uint8Array(onDisk), payload);
    },
  );
});

test("a face recorded only with the old `mirror` field is refused without any request", async () => {
  const payload = new Uint8Array([9, 9, 9]);
  const { upstream, ...legacy } = syntheticFace(payload);
  void upstream;
  legacy.mirror = "https://cdn.example/Synthetic-Regular.ttf";
  await withStub(
    () => bodyOf(payload),
    async (dest, calls, dir) => {
      await assert.rejects(download(legacy, dest), /no upstream URL/);
      assert.equal(calls.length, 0, "the legacy field must not be fetched");
      assert.deepEqual(await readdir(dir), []);
    },
  );
});

test("an empty or non-string `upstream` is refused without any request", async () => {
  const payload = new Uint8Array([1]);
  for (const upstream of ["", null, undefined, 42]) {
    await withStub(
      () => bodyOf(payload),
      async (dest, calls) => {
        await assert.rejects(download(syntheticFace(payload, { upstream }), dest), /no upstream URL/);
        assert.equal(calls.length, 0);
      },
    );
  }
});

test("an HTTP error names the upstream URL and writes nothing", async () => {
  const payload = new Uint8Array([1, 2]);
  const face = syntheticFace(payload);
  await withStub(
    () => ({ ok: false, status: 404 }),
    async (dest, _calls, dir) => {
      await assert.rejects(download(face, dest), (error) => {
        assert.match(error.message, /HTTP 404/);
        assert.ok(error.message.includes(face.upstream));
        return true;
      });
      assert.deepEqual(await readdir(dir), []);
    },
  );
});

test("a wrong size or a wrong SHA-256 is rejected and nothing is written", async () => {
  const good = new Uint8Array([1, 2, 3, 4]);
  const face = syntheticFace(good);
  await withStub(
    () => bodyOf(new Uint8Array([1, 2, 3])),
    async (dest, _calls, dir) => {
      await assert.rejects(download(face, dest), /upstream returned 3 bytes/);
      assert.deepEqual(await readdir(dir), []);
    },
  );
  await withStub(
    () => bodyOf(new Uint8Array([4, 3, 2, 1])),
    async (dest, _calls, dir) => {
      await assert.rejects(download(face, dest), /does not match the manifest/);
      assert.deepEqual(await readdir(dir), []);
    },
  );
});

test("every optional face in the real manifest is fetched from its own `upstream` URL", async () => {
  const optional = allManifestFaces().filter((face) => !face.local);
  assert.ok(optional.length > 0, "the manifest has optional faces");
  for (const face of optional) {
    assert.equal(typeof face.upstream, "string", `${face.file} has an upstream URL`);
    assert.match(face.upstream, /^https:\/\//, `${face.file}: upstream is https`);
    // A deliberately wrong-sized body: the request is observed, then rejected,
    // so nothing is written and no real font bytes are needed.
    await withStub(
      () => bodyOf(new Uint8Array([0])),
      async (dest, calls, dir) => {
        await assert.rejects(download(face, dest), /upstream returned 1 bytes/);
        assert.deepEqual(
          calls.map((call) => call.url),
          [face.upstream],
          `${face.file}: exactly one request, to its upstream URL`,
        );
        assert.deepEqual(await readdir(dir), []);
      },
    );
  }
});
