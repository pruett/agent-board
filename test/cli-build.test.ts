/**
 * The single-file build: `bun build --compile` (as `bun run build:cli` runs it) makes a binary
 * that carries its manual and role descriptions, so `--skill` works with no repo files nearby.
 */
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { cleanEnv, tempDir } from "./support/cli-board.ts"

const ROOT = resolve(import.meta.dir, "..")

test("the compiled agent-board prints the manual from an empty directory", async () => {
  const out = join(tempDir("ab-build"), "agent-board")
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }
  // The same command as build:cli, into a temp file.
  const command = pkg.scripts["build:cli"]!.replace("dist/agent-board", out)
  const build = Bun.spawnSync(["sh", "-c", command], { cwd: ROOT, env: cleanEnv(), stdout: "pipe", stderr: "pipe" })
  expect(build.exitCode, build.stderr.toString()).toBe(0)

  const run = Bun.spawnSync([out, "--skill"], { cwd: tempDir("ab-empty"), env: cleanEnv(), stdout: "pipe", stderr: "pipe" })
  expect(run.exitCode).toBe(0)
  const manual = readFileSync(join(ROOT, "packages/cli/manual.md"), "utf8")
  expect(run.stdout.toString().trimEnd()).toBe(manual.trimEnd())

  const role = Bun.spawnSync([out, "--version"], { cwd: tempDir("ab-empty"), env: cleanEnv(), stdout: "pipe" })
  expect(role.stdout.toString()).toContain("agent-board v")
}, 120_000)
