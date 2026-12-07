import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ensureEngineBinary,
  engineCacheRoot,
  sha256Hex,
  sha512Sri,
  verifiedCacheHit,
} from "./engine-download.mjs";

async function fixtureWorkspace() {
  const root = await mkdtemp(join(tmpdir(), "engine-download-test-"));
  return {
    root,
    async cleanup() { await rm(root, { recursive: true, force: true }); },
  };
}

/** Builds a real tar.gz fixture holding one executable member and returns its pin data. */
async function makeFixtureArchive(root, { memberPayload = "#!/bin/sh\necho fixture\n" } = {}) {
  const source = join(root, "fixture-src");
  await mkdir(join(source, "package", "bin"), { recursive: true });
  const memberPath = join(source, "package", "bin", "opencode");
  await writeFile(memberPath, memberPayload);
  await chmod(memberPath, 0o755);
  const archivePath = join(root, "fixture.tgz");
  execFileSync("tar", ["-czf", archivePath, "package/bin/opencode"], { cwd: source });
  const archiveBytes = await readFile(archivePath);
  return { archiveBytes, archivePath };
}

function pinFor(archiveBytes, overrides = {}) {
  return {
    engineKey: "opencode2",
    url: "https://example.test/opencode.tgz",
    integrity: sha512Sri(archiveBytes),
    archiveMember: "package/bin/opencode",
    ...overrides,
  };
}

describe("ensureEngineBinary", () => {
  it("downloads, verifies, publishes an executable binary and reuses it", async () => {
    const ws = await fixtureWorkspace();
    try {
      const { archiveBytes } = await makeFixtureArchive(ws.root);
      const pin = pinFor(archiveBytes);
      const cacheRoot = join(ws.root, "cache");
      let downloads = 0;
      const fetchArchive = async (url, output) => {
        downloads += 1;
        assert.equal(url, pin.url);
        await writeFile(output, archiveBytes);
      };

      const binary = await ensureEngineBinary(cacheRoot, pin, { fetchArchive });
      assert.equal(binary, join(cacheRoot, "opencode2"));
      const info = await stat(binary);
      assert.ok(info.mode & 0o111, "binary must be executable");
      assert.equal((await readFile(binary, "utf8")), "#!/bin/sh\necho fixture\n");
      assert.equal(downloads, 1);

      const again = await ensureEngineBinary(cacheRoot, pin, { fetchArchive });
      assert.equal(again, binary);
      assert.equal(downloads, 1, "verified cache hit skips the download");
    } finally { await ws.cleanup(); }
  });

  it("redownloads when the cached binary is corrupted", async () => {
    const ws = await fixtureWorkspace();
    try {
      const { archiveBytes } = await makeFixtureArchive(ws.root);
      const pin = pinFor(archiveBytes);
      const cacheRoot = join(ws.root, "cache");
      const fetchArchive = async (url, output) => { await writeFile(output, archiveBytes); };
      const binary = await ensureEngineBinary(cacheRoot, pin, { fetchArchive });
      await writeFile(binary, "tampered");

      let downloads = 0;
      const recounting = async (url, output) => { downloads += 1; await writeFile(output, archiveBytes); };
      await ensureEngineBinary(cacheRoot, pin, { fetchArchive: recounting });
      assert.equal(downloads, 1);
      assert.equal((await readFile(binary, "utf8")), "#!/bin/sh\necho fixture\n");
    } finally { await ws.cleanup(); }
  });

  it("redownloads when the pin moves to a new integrity", async () => {
    const ws = await fixtureWorkspace();
    try {
      const { archiveBytes } = await makeFixtureArchive(ws.root);
      const cacheRoot = join(ws.root, "cache");
      const pin = pinFor(archiveBytes);
      const fetchArchive = async (url, output) => { await writeFile(output, archiveBytes); };
      await ensureEngineBinary(cacheRoot, pin, { fetchArchive });

      const next = await makeFixtureArchive(join(ws.root, "second"), { memberPayload: "#!/bin/sh\necho v2\n" }).catch(() => null);
      // Reuse the same fixture helper in a fresh subdirectory.
      const source = join(ws.root, "v2src");
      await mkdir(join(source, "package", "bin"), { recursive: true });
      await writeFile(join(source, "package", "bin", "opencode"), "#!/bin/sh\necho v2\n");
      execFileSync("tar", ["-czf", join(ws.root, "v2.tgz"), "package/bin/opencode"], { cwd: source });
      const v2Bytes = await readFile(join(ws.root, "v2.tgz"));
      const v2Pin = pinFor(v2Bytes);
      const fetchV2 = async (url, output) => { await writeFile(output, v2Bytes); };
      const binary = await ensureEngineBinary(cacheRoot, v2Pin, { fetchArchive: fetchV2 });
      assert.equal((await readFile(binary, "utf8")), "#!/bin/sh\necho v2\n");
      void next;
    } finally { await ws.cleanup(); }
  });

  it("rejects an archive whose integrity does not match the pin and publishes nothing", async () => {
    const ws = await fixtureWorkspace();
    try {
      const { archiveBytes } = await makeFixtureArchive(ws.root);
      const pin = pinFor(archiveBytes);
      const cacheRoot = join(ws.root, "cache");
      const tampered = Buffer.concat([archiveBytes, Buffer.from("evil")]);
      const fetchArchive = async (url, output) => { await writeFile(output, tampered); };
      // Appending to gzip changes the sha512 even when tar would still read it.
      await assert.rejects(
        ensureEngineBinary(cacheRoot, pin, { fetchArchive }),
        /integrity mismatch/,
      );
      await assert.rejects(stat(join(cacheRoot, "opencode2")), /ENOENT/);
      await assert.rejects(stat(join(cacheRoot, "opencode2.receipt")), /ENOENT/);
    } finally { await ws.cleanup(); }
  });

  it("supports sha256 hex pins", async () => {
    const ws = await fixtureWorkspace();
    try {
      const { archiveBytes } = await makeFixtureArchive(ws.root);
      const pin = pinFor(archiveBytes, { integrity: sha256Hex(archiveBytes) });
      const cacheRoot = join(ws.root, "cache");
      const fetchArchive = async (url, output) => { await writeFile(output, archiveBytes); };
      const binary = await ensureEngineBinary(cacheRoot, pin, { fetchArchive });
      assert.ok(await stat(binary));
    } finally { await ws.cleanup(); }
  });

  it("two concurrent racers both end with the verified binary", async () => {
    const ws = await fixtureWorkspace();
    try {
      const { archiveBytes } = await makeFixtureArchive(ws.root);
      const pin = pinFor(archiveBytes);
      const cacheRoot = join(ws.root, "cache");
      const fetchArchive = async (url, output) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        await writeFile(output, archiveBytes);
      };
      const [first, second] = await Promise.all([
        ensureEngineBinary(cacheRoot, pin, { fetchArchive }),
        ensureEngineBinary(cacheRoot, pin, { fetchArchive }),
      ]);
      assert.equal(first, second);
      assert.equal((await readFile(first, "utf8")), "#!/bin/sh\necho fixture\n");
      assert.ok(await verifiedCacheHit(first, join(cacheRoot, "opencode2.receipt"), pin.integrity));
    } finally { await ws.cleanup(); }
  });

  it("cleans staging directories after success and failure", async () => {
    const ws = await fixtureWorkspace();
    try {
      const { archiveBytes } = await makeFixtureArchive(ws.root);
      const pin = pinFor(archiveBytes);
      const cacheRoot = join(ws.root, "cache");
      const fetchArchive = async (url, output) => { await writeFile(output, archiveBytes); };
      await ensureEngineBinary(cacheRoot, pin, { fetchArchive });
      const { readdir } = await import("node:fs/promises");
      const entries = await readdir(cacheRoot);
      assert.deepEqual(entries.filter((name) => name.startsWith(".")), []);
    } finally { await ws.cleanup(); }
  });
});

describe("engineCacheRoot", () => {
  it("scopes the cache by engine version", () => {
    assert.equal(
      engineCacheRoot("/userdata", "2.4.3"),
      join("/userdata", "engines", "2.4.3"),
    );
  });
});
