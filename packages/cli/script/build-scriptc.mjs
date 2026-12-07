// Compiles the CLI to a single native binary with scriptc (https://github.com/espetro/scriptc).
// Usage: node script/build-scriptc.mjs [outfile]
// Requires: scriptc on PATH or via npx, plus SCRIPTC_CHECKER=tsgo (works around
// the native checker crash in espetro/scriptc#17).
import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const outfile = resolve(process.argv[2] ?? `${cliRoot}/dist/openwork-cli`)
mkdirSync(dirname(outfile), { recursive: true })

const env = {
  ...process.env,
  SCRIPTC_CHECKER: process.env.SCRIPTC_CHECKER ?? "tsgo",
}
const result = spawnSync(
  "npx",
  ["-y", "scriptc", "build", "bin/openwork.mjs", "-o", outfile, "--optimization", "release"],
  { cwd: cliRoot, env, stdio: "inherit" },
)
process.exitCode = result.status ?? 1
