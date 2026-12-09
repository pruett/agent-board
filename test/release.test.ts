/**
 * The release a bot installs from: scripts/release.ts builds this machine's binary (gzipped),
 * SHA256SUMS and install.sh; install.sh installs it from those files after checking its sum, and
 * refuses a download whose sum differs.
 */
import { expect, test } from "bun:test"
import { appendFileSync, cpSync, existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { cleanEnv, tempDir } from "./support/cli-board.ts"

const ROOT = resolve(import.meta.dir, "..")
const pkg = JSON.parse(readFileSync(join(ROOT, "packages/cli/package.json"), "utf8")) as { version: string }
const host = `${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`

const run = (cmd: ReadonlyArray<string>, env: Record<string, string> = {}) => {
  const r = Bun.spawnSync([...cmd], { cwd: ROOT, env: cleanEnv(env), stdout: "pipe", stderr: "pipe" })
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
}

test("release.ts builds a target's .gz, SHA256SUMS and install.sh; install.sh checks the sum and installs it", () => {
  const out = join(tempDir("ab-release"), "release")
  const built = run([process.execPath, "--no-env-file", "scripts/release.ts", "--tag", `v${pkg.version}`, "--target", host, "--out", out])
  expect(built.code, built.stderr).toBe(0)
  const sums = readFileSync(join(out, "SHA256SUMS"), "utf8")
  expect(sums).toMatch(new RegExp(`^[0-9a-f]{64}  agent-board-${host}\\.gz\\n$`))
  expect(built.stdout).toBe(sums)
  expect(readFileSync(join(out, "install.sh"), "utf8")).toBe(readFileSync(join(ROOT, "scripts/install.sh"), "utf8"))

  const bin = join(tempDir("ab-bin"), "bin")
  const installed = run(["sh", join(out, "install.sh")], { AGENT_BOARD_RELEASE: `file://${out}`, AGENT_BOARD_BIN_DIR: bin })
  expect(installed.code, installed.stderr).toBe(0)
  expect(installed.stderr).toContain(`installed agent-board v${pkg.version} (${host}) to ${bin}/agent-board`)
  expect(run([join(bin, "agent-board"), "--version"]).stdout.trim()).toBe(`agent-board v${pkg.version}`)

  // A download that isn't what SHA256SUMS says is refused, and nothing is installed.
  const bad = join(tempDir("ab-bad"), "release")
  cpSync(out, bad, { recursive: true })
  appendFileSync(join(bad, `agent-board-${host}.gz`), "x")
  const badBin = join(tempDir("ab-badbin"), "bin")
  const refused = run(["sh", join(bad, "install.sh")], { AGENT_BOARD_RELEASE: `file://${bad}`, AGENT_BOARD_BIN_DIR: badBin })
  expect(refused.code).toBe(1)
  expect(refused.stderr).toContain(`install.sh: checksum mismatch for agent-board-${host}.gz`)
  expect(existsSync(join(badBin, "agent-board"))).toBe(false)
}, 120_000)

test("release.ts refuses a tag that isn't v<version> of packages/cli, and an unknown target", () => {
  const tag = run([process.execPath, "--no-env-file", "scripts/release.ts", "--tag", "v99.0.0", "--out", tempDir("ab-rel-tag")])
  expect(tag.code).toBe(2)
  expect(tag.stderr).toContain(`tag v99.0.0 is not v${pkg.version}`)
  const target = run([process.execPath, "--no-env-file", "scripts/release.ts", "--target", "windows-x64", "--out", tempDir("ab-rel-target")])
  expect(target.code).toBe(2)
  expect(target.stderr).toContain("unknown target windows-x64")
})
