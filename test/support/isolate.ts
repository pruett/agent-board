/**
 * Loaded before every test file (bunfig.toml, `[test] preload`): the tests' state home is a fresh
 * temp folder, never `~/.local/state`. A test must not talk to this Mac's live runner: its socket
 * (opShare.ts, `$XDG_STATE_HOME/agent-board/op/op.sock`) answers with the real config's secrets.
 * `cleanEnv` (cli-board.ts) hands the same folder to the CLI processes the tests start.
 *
 * Git in tests (worktree.test.ts, pipeline.test.ts, and the runner's own git calls) reads a test
 * config, never this Mac's global or system one: a global `commit.gpgsign` and the git-lfs filter
 * made each `git init`, `commit` and `clone` take 0.5-1 s instead of ~30 ms. The test config turns
 * off auto maintenance, which otherwise starts one more git process after each commit and fetch.
 */
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "ab-test-state-"))

const gitConfig = join(process.env.XDG_STATE_HOME, "gitconfig")
writeFileSync(gitConfig, "[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n")
process.env.GIT_CONFIG_GLOBAL = gitConfig
process.env.GIT_CONFIG_NOSYSTEM = "1"
