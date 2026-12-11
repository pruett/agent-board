/**
 * Loaded before every test file (bunfig.toml, `[test] preload`): the tests' state home is a fresh
 * temp folder, never `~/.local/state`. A test must not talk to this Mac's live runner: its socket
 * (opShare.ts, `$XDG_STATE_HOME/agent-board/op/op.sock`) answers with the real config's secrets.
 * `cleanEnv` (cli-board.ts) hands the same folder to the CLI processes the tests start.
 */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "ab-test-state-"))
