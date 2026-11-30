/**
 * Loads our board's settings into `process.env` for `bun run vb` and `bun run agent`.
 * Variables already in the environment win (a cloud VM injects them); otherwise they come
 * from `.env` at the repo root (a laptop; template in `.env.example`).
 *
 * Which board: `AGENT_BOARD` on `BOARD_HOST` (default the deployed Worker) gives `BOARD_URL`, and
 * wins over a `BOARD_URL` that is also set. Neither set: the default board, `board`.
 * `bun run agent-board list` shows the names.
 */
import { join } from "node:path"
import { parseEnv } from "node:util"
import { boardSite, DEFAULT_BOARD } from "../hosts/cloudflare/src/boards.ts"

export const repoRoot = join(import.meta.dir, "..")

const file = Bun.file(join(repoRoot, ".env"))
if (await file.exists())
  for (const [key, value] of Object.entries(parseEnv(await file.text()))) process.env[key] ??= value
process.env.BOARD_HOST ??= "https://board.pruett.workers.dev"
if (process.env.AGENT_BOARD) process.env.BOARD_URL = boardUrl(process.env.AGENT_BOARD)
else process.env.BOARD_URL ??= boardUrl(DEFAULT_BOARD)

/** A board's URL on `BOARD_HOST`. */
export function boardUrl(name: string): string {
  const host = new URL(process.env.BOARD_HOST!).origin
  return host + boardSite(name, host + "/api/board").basePath
}
