/**
 * `[board] tokens` in config.toml, edited in place for `board mint`: one line changes (or one is
 * added under `[board]`), every other line, comment included, stays as written. The edit is
 * checked by parsing the result: it must read back as the old file with only `[board] tokens`
 * changed, or nothing is written.
 */
import { Result } from "effect"
import { parseToml } from "./toml.ts"

/** One `[board] tokens` entry's value: who a token signs in as, and its grant. */
export type BoardTokenOwner = { readonly id: string; readonly handle: string; readonly can?: unknown }

const isTable = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** The document with `board.tokens` dropped, as JSON with sorted keys, to compare two versions. */
const withoutTokens = (doc: Record<string, unknown>): string => {
  const board = isTable(doc.board) ? { ...doc.board } : {}
  delete board.tokens
  const sorted = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sorted) : isTable(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v
  return JSON.stringify(sorted({ ...doc, board }))
}

/**
 * `text` with `{hash: owner}` merged into `[board] tokens`, or why not. Refused when there is no
 * `[board]` table, when `tokens` is a reference (`op://…`, `$NAME`) rather than the JSON itself, or
 * when an entry already signs in as `owner.id`.
 */
export const addBoardToken = (text: string, hash: string, owner: BoardTokenOwner): Result.Result<string, string> => {
  const old = parseToml(text)
  if (Result.isFailure(old)) return Result.fail("the config file is not TOML")
  if (!isTable(old.success.board)) return Result.fail("the config file has no [board] table; tokens belong to the board's machine")
  const written = old.success.board.tokens
  let tokens: Record<string, unknown> = {}
  if (written !== undefined) {
    if (typeof written !== "string") return Result.fail("[board] tokens is not a string of JSON")
    if (written.startsWith("op://") || written.startsWith("$")) {
      return Result.fail(`[board] tokens is a reference (${written}), not the JSON itself; merge the entry there by hand`)
    }
    try {
      const parsed: unknown = JSON.parse(written)
      if (!isTable(parsed)) return Result.fail("[board] tokens is not a JSON object")
      tokens = parsed
    } catch {
      return Result.fail("[board] tokens is not JSON")
    }
  }
  const taken = Object.values(tokens).some((t) => isTable(t) && t.id === owner.id)
  if (taken) return Result.fail(`[board] tokens already has ${owner.id}; remove its entry first to mint a new one`)
  const json = JSON.stringify({ ...tokens, [hash]: owner })
  if (json.includes("'")) return Result.fail("the entry holds a ' and cannot be written as a literal string")
  const line = `tokens = '${json}'`

  const lines = text.split("\n")
  const header = lines.findIndex((l) => /^\s*\[board\]\s*(#.*)?$/.test(l))
  if (header < 0) return Result.fail("could not find the [board] header line")
  let end = lines.findIndex((l, i) => i > header && /^\s*\[/.test(l))
  if (end < 0) end = lines.length
  const at = lines.findIndex((l, i) => i > header && i < end && /^\s*tokens\s*=/.test(l))
  const next = at >= 0
    ? [...lines.slice(0, at), line, ...lines.slice(at + 1)]
    : [...lines.slice(0, header + 1), line, ...lines.slice(header + 1)]
  const out = next.join("\n")

  const back = parseToml(out)
  const ok = Result.isSuccess(back)
    && isTable(back.success.board)
    && back.success.board.tokens === json
    && withoutTokens(back.success) === withoutTokens(old.success)
  return ok ? Result.succeed(out) : Result.fail("could not change [board] tokens on its own line (is it a multi-line string?); merge the entry by hand")
}
