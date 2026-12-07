// Wiring between the engine download core (engine-download.mjs) and the app's
// runtime startup: resolves the pinned OpenCode v2 artifact for this platform
// and ensures a binary exists in the versioned user cache when no bundled
// sidecar provides one. Scoped to v2 on purpose: the v1 engine is migration
// legacy on its way out, so it keeps the bundled-only behavior instead of
// gaining new infrastructure.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { ensureEngineBinary, engineCacheRoot } from "./engine-download.mjs";

/** Artifact key rules mirrored from scripts/prepare-opencode-v2.mjs. */
export function opencodeV2ArtifactKeyFor(platform, arch, { musl = false } = {}) {
  const archKey = arch === "arm64" ? "arm64" : arch === "x64" ? "x64-baseline" : null;
  if (!archKey) return null;
  const suffix = platform === "linux" && musl ? "-musl" : "";
  if (platform === "darwin") return `darwin-${archKey}`;
  if (platform === "linux") return `linux-${archKey}${suffix}`;
  if (platform === "win32") return `windows-${archKey}`;
  return null;
}

function readJsonIfExists(candidate) {
  try {
    return existsSync(candidate) ? JSON.parse(readFileSync(candidate, "utf8")) : null;
  } catch {
    return null;
  }
}

/**
 * Locates the v2 artifact pins in dev and packaged layouts. The JSON ships
 * inside server/, which electron-builder packages alongside the server bundle.
 * `roots` are the candidate base directories to probe, in order.
 */
export function loadOpencodeV2Artifacts(roots) {
  const relatives = [
    join("server", "src", "opencode-v2-artifacts.json"),
    join("..", "server", "src", "opencode-v2-artifacts.json"),
    join("..", "..", "server", "src", "opencode-v2-artifacts.json"),
  ];
  for (const root of roots) {
    for (const relative of relatives) {
      const parsed = readJsonIfExists(join(root, relative));
      if (parsed?.platforms) return parsed;
    }
  }
  return null;
}

export function opencodeV2PinFor(artifacts, { platform = process.platform, arch = process.arch, musl = false } = {}) {
  const key = opencodeV2ArtifactKeyFor(platform, arch, { musl });
  const artifact = key ? artifacts?.platforms?.[key] : null;
  if (!artifact?.url || !artifact?.integrity) return null;
  return {
    engineKey: "opencode2",
    url: artifact.url,
    integrity: artifact.integrity,
    archiveMember: `package/bin/${key.startsWith("windows-") ? "opencode.exe" : "opencode"}`,
    sign: platform === "darwin",
  };
}

/**
 * Returns the versioned cache directory for the v2 engine, or null when the
 * artifact pins cannot be located (dev checkouts without the server tree).
 */
export function opencodeV2CacheDir(userDataDir, artifactRoots) {
  const artifacts = loadOpencodeV2Artifacts(artifactRoots);
  if (!artifacts?.version) return null;
  return engineCacheRoot(userDataDir, artifacts.version);
}

/**
 * Ensures the v2 engine binary is available in `cacheDir` unless one of the
 * bundled sidecar dirs already provides it. Returns the resolved binary path
 * or null when a bundled copy wins. Throws on download/integrity failure so
 * the caller can surface an actionable startup error.
 */
export async function ensureOpencodeV2(cacheDir, bundledSidecarDirs, {
  artifactRoots,
  platform = process.platform,
  arch = process.arch,
  musl = false,
  ensure = ensureEngineBinary,
  exists = existsSync,
} = {}) {
  const binaryName = platform === "win32" ? "opencode2.exe" : "opencode2";
  for (const directory of bundledSidecarDirs) {
    if (directory && exists(join(directory, binaryName))) return null;
  }
  const artifacts = loadOpencodeV2Artifacts(artifactRoots);
  const pin = opencodeV2PinFor(artifacts, { platform, arch, musl });
  if (!pin) throw new Error(`No verified OpenCode v2 artifact for ${platform}/${arch}`);
  return ensure(cacheDir, pin);
}
