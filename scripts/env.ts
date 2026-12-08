/**
 * Loads our board's settings into `process.env` for `bun run vb`.
 * Variables already in the environment win (a cloud VM injects them); otherwise they come
 * from `.env` at the repo root (a laptop; template in `.env.example`).
 *
 * Which board: `BOARD_URL`, else `/api/board` on `BOARD_HOST`, else the local
 * `agent-board board serve` at http://localhost:8788/api/board. One database is one board.
 */
import { join } from "node:path"
import { parseEnv } from "node:util"

export const repoRoot = join(import.meta.dir, "..")

/** Where `agent-board board serve` listens by default. */
export const LOCAL_BOARD_URL = "http://localhost:8788/api/board"

// Parsed with node:util parseEnv, not ConfigProvider.fromDotEnvContents: that one keeps the quotes
// and `;` of `export X="abc";` and cuts `X="abc#def"` at the `#`, so existing .env files would change meaning.
const file = Bun.file(join(repoRoot, ".env"))
if (await file.exists())
  for (const [key, value] of Object.entries(parseEnv(await file.text()))) process.env[key] ??= value
process.env.BOARD_URL ??= process.env.BOARD_HOST
  ? new URL(process.env.BOARD_HOST).origin + "/api/board"
  : LOCAL_BOARD_URL
