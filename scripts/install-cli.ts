/**
 * `bun run install:cli`: build the CLI from this checkout and install it as `~/.local/bin/agent-board`
 * (or `$AGENT_BOARD_BIN`). The binary's `--version` names the commit it was built from, `+dirty`
 * when the checkout had uncommitted changes, so a stale install shows. The swap is a rename, so a
 * runner or board serve running the old binary keeps running; restart them to pick up the new one.
 * The binary it replaces is kept as `~/.local/state/agent-board/backups/agent-board.previous`
 * (`$XDG_STATE_HOME` when set).
 */
import { copyFileSync, existsSync, mkdirSync, renameSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const git = (...args: Array<string>): string =>
  Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe" }).stdout.toString().trim()

const sha = git("rev-parse", "--short", "HEAD")
if (sha === "") throw new Error(`install:cli: ${root} is not a git checkout`)
const commit = git("status", "--porcelain", "--untracked-files=no") === "" ? sha : `${sha}+dirty`

const dest = process.env.AGENT_BOARD_BIN ?? join(homedir(), ".local", "bin", "agent-board")
const built = `${dest}.new`
mkdirSync(dirname(dest), { recursive: true })

const build = Bun.spawnSync([
  process.execPath, "build", "--compile", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
  `--define=AGENT_BOARD_COMMIT=${JSON.stringify(commit)}`,
  "packages/cli/src/main.ts", "--outfile", built,
], { cwd: root, stdout: "pipe", stderr: "pipe" })
if (build.exitCode !== 0) {
  console.error(build.stderr.toString())
  process.exit(build.exitCode ?? 1)
}

if (existsSync(dest)) {
  const backups = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "agent-board", "backups")
  mkdirSync(backups, { recursive: true })
  copyFileSync(dest, join(backups, "agent-board.previous"))
}
renameSync(built, dest)

const version = Bun.spawnSync([dest, "--version"], { stdout: "pipe" }).stdout.toString().trim()
console.log(`installed ${dest}: ${version}`)
console.log("restart the runner and board serve to run it")
