/**
 * `agent-board board mint`: an agent token's sha256 merged into config.toml's `[board] tokens` on its
 * own line, every other line kept; the token to 1Password (on stdin) or printed once.
 */
import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit, Option, Result } from "effect"
import { sha256Hex } from "@board/auth-token"
import { addBoardToken } from "../packages/cli/src/boardTokens.ts"
import { boardMint } from "../packages/cli/src/commands/board.ts"
import type { OpRun } from "../packages/cli/src/opWrite.ts"
import { platformLayer } from "../packages/cli/src/settings.ts"

const config = `#:schema ./config.schema.json
url = "http://localhost:8788/api/board"

# The board.
[board]
databaseUrl = "op://Personal/Agent Board/DATABASE_URL"
# Agent tokens.
tokens = '{"aa":{"id":"token:agent:gateway","handle":"gateway","can":{"p/":"all"}}}'

[gateway]
boardToken = "$GW"
`

const owner = { id: "token:agent:gateway-owner", handle: "gateway-owner", can: { main: ["read", "post", "label"] } }

describe("addBoardToken", () => {
  test("replaces the tokens line only, keeping the other entries", () => {
    const out = addBoardToken(config, "bb", owner)
    expect(Result.isSuccess(out)).toBe(true)
    const text = (out as Result.Success<string, string>).success
    const before = config.split("\n"), after = text.split("\n")
    expect(after).toHaveLength(before.length)
    expect(after.filter((l, i) => l !== before[i])).toHaveLength(1)
    const tokens = JSON.parse((Bun.TOML.parse(text) as any).board.tokens)
    expect(Object.keys(tokens)).toEqual(["aa", "bb"])
    expect(tokens.bb).toEqual(owner)
  })

  test("adds a tokens line under [board] when there is none", () => {
    const text = config.replace(/# Agent tokens.\ntokens = .*\n/, "")
    const out = addBoardToken(text, "bb", owner)
    expect(Result.isSuccess(out)).toBe(true)
    const parsed = Bun.TOML.parse((out as Result.Success<string, string>).success) as any
    expect(JSON.parse(parsed.board.tokens)).toEqual({ bb: owner })
    expect(parsed.gateway.boardToken).toBe("$GW")
  })

  test("refuses a name already there, a reference, and a file without [board]", () => {
    expect(Result.isFailure(addBoardToken(config, "cc", { id: "token:agent:gateway", handle: "gateway" }))).toBe(true)
    expect(Result.isFailure(addBoardToken(config.replace(/tokens = .*/, `tokens = "op://P/I/tokens"`), "bb", owner))).toBe(true)
    expect(Result.isFailure(addBoardToken(`url = "x"\n`, "bb", owner))).toBe(true)
  })
})

describe("boardMint", () => {
  const ownerEnv = {}
  const run = <A, E>(effect: Effect.Effect<A, E, any>) => {
    const lines: Array<string> = []
    const log = console.log
    console.log = (...a: Array<unknown>) => void lines.push(a.join(" "))
    return Effect.runPromiseExit(Effect.provide(effect, platformLayer) as Effect.Effect<A, E>).finally(() => {
      console.log = log
    }).then((exit) => ({ exit, out: lines.join("\n") }))
  }
  const fakeOp = () => {
    const calls: Array<{ argv: ReadonlyArray<string>; stdin?: string }> = []
    const opRun: OpRun = (argv, stdin) =>
      Effect.sync(() => {
        calls.push({ argv, ...(stdin === undefined ? {} : { stdin }) })
        return argv[1] === "get"
          ? { exitCode: 1, stdout: "", stderr: `[ERROR] "Agent Board" isn't an item` }
          : { exitCode: 0, stdout: "{}", stderr: "" }
      })
    return { calls, run: opRun }
  }

  test("--op: the token goes to 1Password on stdin; its sha256 into the file, through a symlink", async () => {
    const dir = mkdtempSync(join(tmpdir(), "board-mint-"))
    writeFileSync(join(dir, "real.toml"), config)
    symlinkSync(join(dir, "real.toml"), join(dir, "config.toml"))
    const op = fakeOp()
    const { exit, out } = await run(boardMint(
      { name: "gateway-owner", can: Option.some(`{"main": ["read","post","label"]}`), op: Option.some("op://Personal/Agent Board/gateway_owner_token") },
      { run: op.run, path: join(dir, "config.toml") },
      ownerEnv,
    ))
    expect(Exit.isSuccess(exit)).toBe(true)
    const token = JSON.parse(op.calls[1]!.stdin!).fields[0].value as string
    expect(out).not.toContain(token)
    for (const c of op.calls) expect(c.argv.join(" ")).not.toContain(token)
    const tokens = JSON.parse((Bun.TOML.parse(readFileSync(join(dir, "real.toml"), "utf8")) as any).board.tokens)
    expect(tokens[await sha256Hex(token)]).toEqual(owner)
  })

  test("refused inside an agent session, and for a bad --can, writing nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "board-mint-"))
    const path = join(dir, "config.toml")
    writeFileSync(path, config)
    const agent = await run(boardMint({ name: "x", can: Option.none(), op: Option.none() }, { path }, { AGENT_BOARD_ROLE: "lead" }))
    expect(Exit.isFailure(agent.exit)).toBe(true)
    const bad = await run(boardMint({ name: "x", can: Option.some(`{"*": ["fly"]}`), op: Option.none() }, { path }, ownerEnv))
    expect(Exit.isFailure(bad.exit)).toBe(true)
    expect(readFileSync(path, "utf8")).toBe(config)
  })
})
