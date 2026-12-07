// Runtime engine provisioning: downloads a pinned engine archive once per
// version into a user-writable cache, verifies integrity before anything is
// executed, and reuses the verified binary on later starts. Mirrors the
// build-time sidecar preparation (scripts/prepare-opencode-*.mjs) but async,
// because it runs inside the app instead of the packaging job.
//
// Layout inside the cache root:
//   <cacheRoot>/<engineKey>            the verified, executable binary
//   <cacheRoot>/<engineKey>.receipt    integrity receipts for the fast path
//   <cacheRoot>/.<engineKey>-<random>  per-attempt staging, always cleaned up
//
// Concurrency: several app instances may race a first download. Each downloads
// into its own staging directory and publishes with atomic renames, so the
// worst outcome is duplicated download bytes, never a corrupt binary. The
// receipt is only written after the binary passes verification, and the fast
// path re-hashes the binary against it, so a partial publication is detected
// and redone rather than executed.

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const sha512Sri = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

function tarCommand(platform = process.platform, env = process.env) {
  if (platform !== "win32") return "tar";
  // Windows bsdtar reads ZIP files; GNU tar from Git Bash on PATH does not.
  const systemRoot = env.SystemRoot?.trim() || env.windir?.trim() || "C:\\Windows";
  return join(systemRoot, "System32", "tar.exe");
}

async function downloadArchive(url, output, { platform = process.platform } = {}) {
  const curl = platform === "win32" ? "curl.exe" : "curl";
  await execFileAsync(curl, [
    "--fail", "--location", "--silent", "--show-error",
    "--connect-timeout", "20", "--max-time", "600",
    "--retry", "2", "--retry-all-errors", "--retry-max-time", "900",
    "--output", output, url,
  ]);
}

/** True when the cached binary exists and matches the receipt's digest. */
export async function verifiedCacheHit(binaryPath, receiptPath, expectedIntegrity) {
  try {
    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    if (receipt.integrity !== expectedIntegrity) return false;
    const bytes = await readFile(binaryPath);
    return sha256Hex(bytes) === receipt.binarySha256;
  } catch {
    return false;
  }
}

/**
 * Ensures the engine binary described by `pin` exists in `cacheRoot`, downloading
 * and verifying it when missing or stale. Returns the binary path.
 *
 * pin: {
 *   engineKey:    stable file base name, e.g. "opencode2"
 *   url:          pinned archive URL
 *   integrity:    archive digest, either "sha512-<base64>" or a sha256 hex string
 *   archiveMember: member path inside the archive, e.g. "package/bin/opencode"
 *   zip?:         true for zip archives (opencode v1), omit for tar.gz
 *   sign?:        platform/arch predicate for the macOS ad-hoc codesign step
 * }
 *
 * fetchArchive/extractMember are injectable for tests; the production path uses
 * the system curl and tar exactly like the build-time preparation.
 */
export async function ensureEngineBinary(cacheRoot, pin, {
  fetchArchive = downloadArchive,
  platform = process.platform,
  env = process.env,
} = {}) {
  if (!pin?.engineKey || !pin.url || !pin.integrity || !pin.archiveMember) {
    throw new Error("Engine pin requires engineKey, url, integrity and archiveMember");
  }
  const isWindows = platform === "win32";
  const binaryName = `${pin.engineKey}${isWindows ? ".exe" : ""}`;
  const binaryPath = join(cacheRoot, binaryName);
  const receiptPath = join(cacheRoot, `${pin.engineKey}.receipt`);
  await mkdir(cacheRoot, { recursive: true });

  if (await verifiedCacheHit(binaryPath, receiptPath, pin.integrity)) return binaryPath;

  const staging = await mkdtemp(join(cacheRoot, `.${pin.engineKey}-`));
  try {
    const archive = join(staging, pin.zip ? "archive.zip" : "archive.tgz");
    await fetchArchive(pin.url, archive, { platform });
    const archiveBytes = await readFile(archive);
    const actualIntegrity = pin.integrity.startsWith("sha512-")
      ? sha512Sri(archiveBytes)
      : sha256Hex(archiveBytes);
    if (actualIntegrity !== pin.integrity) {
      throw new Error(`Engine archive integrity mismatch for ${pin.engineKey}`);
    }

    const extractCwd = staging;
    // tar auto-detects gzip and zip (bsdtar); relative member paths keep GNU tar
    // on Windows Git Bash from misreading drive letters as remote hosts.
    await execFileAsync(tarCommand(platform, env), [
      "-xf", join(staging, pin.zip ? "archive.zip" : "archive.tgz"), pin.archiveMember,
    ], { cwd: extractCwd });
    const extracted = join(staging, pin.archiveMember);
    const stagedBinary = join(staging, binaryName);
    await copyFile(extracted, stagedBinary);
    await chmod(stagedBinary, 0o755);

    if (platform === "darwin" && pin.sign === true) {
      await execFileAsync("codesign", ["--force", "--sign", "-", stagedBinary]);
    }

    // Publish atomically: same-directory renames cannot leave a half-copied
    // binary visible, and the receipt only appears after the binary is final.
    const binarySha256 = sha256Hex(await readFile(stagedBinary));
    await rename(stagedBinary, binaryPath);
    const receiptStaging = join(staging, "receipt.json");
    await writeFile(receiptStaging, JSON.stringify({ integrity: pin.integrity, binarySha256 }));
    await rename(receiptStaging, receiptPath);
    return binaryPath;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Cache root inside Electron's userData, versioned so engine upgrades never share a directory. */
export function engineCacheRoot(userDataDir, engineVersion) {
  return join(userDataDir, "engines", engineVersion);
}
