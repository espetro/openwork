import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ensureOpencodeV2,
  loadOpencodeV2Artifacts,
  opencodeV2ArtifactKeyFor,
  opencodeV2CacheDir,
  opencodeV2PinFor,
} from "./engine-provision.mjs";

const artifactsFixture = {
  version: "9.9.9",
  platforms: {
    "linux-x64-baseline": { url: "https://example.test/linux.tgz", integrity: "sha512-abc" },
    "darwin-arm64": { url: "https://example.test/darwin.tgz", integrity: "sha512-def" },
    "windows-x64-baseline": { url: "https://example.test/win.tgz", integrity: "sha512-ghi" },
  },
};

async function artifactTree() {
  const root = await mkdtemp(join(tmpdir(), "engine-provision-test-"));
  await mkdir(join(root, "server", "src"), { recursive: true });
  await writeFile(
    join(root, "server", "src", "opencode-v2-artifacts.json"),
    JSON.stringify(artifactsFixture),
  );
  return {
    root,
    async cleanup() { await rm(root, { recursive: true, force: true }); },
  };
}

describe("opencodeV2ArtifactKeyFor", () => {
  it("maps platform/arch to artifact keys", () => {
    assert.equal(opencodeV2ArtifactKeyFor("linux", "x64"), "linux-x64-baseline");
    assert.equal(opencodeV2ArtifactKeyFor("linux", "x64", { musl: true }), "linux-x64-baseline-musl");
    assert.equal(opencodeV2ArtifactKeyFor("darwin", "arm64"), "darwin-arm64");
    assert.equal(opencodeV2ArtifactKeyFor("win32", "x64"), "windows-x64-baseline");
    assert.equal(opencodeV2ArtifactKeyFor("freebsd", "x64"), null);
  });
});

describe("loadOpencodeV2Artifacts", () => {
  it("reads pins from the server tree under a probed root", async () => {
    const tree = await artifactTree();
    try {
      const loaded = loadOpencodeV2Artifacts([tree.root]);
      assert.equal(loaded.version, "9.9.9");
    } finally { await tree.cleanup(); }
  });

  it("returns null when nothing matches", async () => {
    // Probe an isolated empty root: the fallback relatives climb at most two
    // levels, so a root three levels deep inside an empty tree cannot resolve.
    const tree = await artifactTree();
    try {
      const empty = join(tree.root, "isolated", "a", "b", "c");
      await mkdir(empty, { recursive: true });
      assert.equal(loadOpencodeV2Artifacts([empty]), null);
    } finally { await tree.cleanup(); }
  });
});

describe("opencodeV2PinFor", () => {
  it("builds the engine pin for a supported platform", () => {
    const pin = opencodeV2PinFor(artifactsFixture, { platform: "linux", arch: "x64" });
    assert.equal(pin.engineKey, "opencode2");
    assert.equal(pin.url, "https://example.test/linux.tgz");
    assert.equal(pin.archiveMember, "package/bin/opencode");
    assert.equal(pin.sign, false);
  });

  it("uses the .exe member on windows and signs on darwin", () => {
    const win = opencodeV2PinFor(artifactsFixture, { platform: "win32", arch: "x64" });
    assert.equal(win.archiveMember, "package/bin/opencode.exe");
    const mac = opencodeV2PinFor(artifactsFixture, { platform: "darwin", arch: "arm64" });
    assert.equal(mac.sign, true);
  });

  it("returns null for an unpinned platform", () => {
    assert.equal(opencodeV2PinFor(artifactsFixture, { platform: "linux", arch: "arm64" }), null);
  });
});

describe("opencodeV2CacheDir", () => {
  it("scopes by artifact version", async () => {
    const tree = await artifactTree();
    try {
      assert.equal(
        opencodeV2CacheDir("/userdata", [tree.root]),
        join("/userdata", "engines", "9.9.9"),
      );
    } finally { await tree.cleanup(); }
  });
});

describe("ensureOpencodeV2", () => {
  it("does nothing when a bundled sidecar already provides the engine", async () => {
    const tree = await artifactTree();
    try {
      let ensured = 0;
      const result = await ensureOpencodeV2("/cache", ["/bundled"], {
        artifactRoots: [tree.root],
        ensure: async () => { ensured += 1; },
        exists: () => true,
      });
      assert.equal(result, null);
      assert.equal(ensured, 0);
    } finally { await tree.cleanup(); }
  });

  it("downloads into the cache when no bundled copy exists", async () => {
    const tree = await artifactTree();
    try {
      const calls = [];
      const binary = await ensureOpencodeV2("/cache", ["/bundled"], {
        artifactRoots: [tree.root],
        platform: "linux",
        arch: "x64",
        ensure: async (cacheDir, pin) => {
          calls.push({ cacheDir, pin });
          return join(cacheDir, "opencode2");
        },
        exists: () => false,
      });
      assert.equal(binary, join("/cache", "opencode2"));
      assert.equal(calls.length, 1);
      assert.equal(calls[0].pin.url, "https://example.test/linux.tgz");
    } finally { await tree.cleanup(); }
  });

  it("throws for an unpinned platform so the caller can surface it", async () => {
    const tree = await artifactTree();
    try {
      await assert.rejects(
        ensureOpencodeV2("/cache", [], {
          artifactRoots: [tree.root],
          platform: "linux",
          arch: "arm64",
          ensure: async () => null,
          exists: () => false,
        }),
        /No verified OpenCode v2 artifact/,
      );
    } finally { await tree.cleanup(); }
  });
});
