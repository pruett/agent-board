/**
 * Loads our board's settings into `process.env` for `bun run vb`.
 * Variables already in the environment win (a cloud VM injects them); otherwise they come
 * from `.env` at the repo root (a laptop; template in `.env.example`).
 *
 * Which board: `AGENT_BOARD` on `BOARD_HOST` (default the deployed Worker) gives `BOARD_URL`, and
 * wins over a `BOARD_URL` that is also set. Neither set: the default board, `board`.
 * `bun run vb boards list` shows the names; `bun run vb --board <name>` picks one for a command.
 */
import { join } from "node:path"
import { ConfigProvider, Effect } from "effect"
import { boardSite, DEFAULT_BOARD } from "../worker/src/boards.ts"

export const repoRoot = join(import.meta.dir, "..")

/**
 * Every variable a provider holds, as name to value. The provider lists names split at `_` (a tree:
 * `BOARD_TOKEN` is `BOARD` › `TOKEN`), so this walks the tree and joins the names back.
 */
const variables = (
  provider: ConfigProvider.ConfigProvider,
  path: ReadonlyArray<string> = [],
): Effect.Effect<Array<[string, string]>, ConfigProvider.SourceError> =>
  Effect.gen(function*() {
    const node = yield* provider.load(path)
    if (node === undefined) return []
    const own: Array<[string, string]> = path.length > 0 && node.value !== undefined ? [[path.join("_"), node.value]] : []
    const children = node._tag === "Record"
      ? [...node.keys]
      : node._tag === "Array"
      ? Array.from({ length: node.length }, (_, i) => String(i))
      : []
    const below = yield* Effect.forEach(children, (key) => variables(provider, [...path, key]))
    return [...own, ...below.flat()]
  })

const file = Bun.file(join(repoRoot, ".env"))
if (await file.exists()) {
  const dotEnv = ConfigProvider.fromDotEnvContents(await file.text(), { preserveEmptyStrings: true })
  for (const [key, value] of await Effect.runPromise(variables(dotEnv))) process.env[key] ??= value
}
process.env.BOARD_HOST ??= "https://board.pruett.workers.dev"
if (process.env.AGENT_BOARD) useBoard(process.env.AGENT_BOARD)
else process.env.BOARD_URL ??= boardUrl(DEFAULT_BOARD)

/** Point this process (and what it starts) at a board by name. */
export function useBoard(name: string): void {
  process.env.AGENT_BOARD = name
  process.env.BOARD_URL = boardUrl(name)
}

/** A board's URL on `BOARD_HOST`. */
export function boardUrl(name: string): string {
  const host = new URL(process.env.BOARD_HOST!).origin
  return host + boardSite(name, host + "/api/board").basePath
}
