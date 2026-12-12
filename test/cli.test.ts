import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { Effect, Redacted } from "effect"
import { makeGateway } from "@agent-board/gateway"
import { BotTokenStore, issueBotToken } from "@agent-board/server"
import { cleanEnv, startTestBoard, tempDir, type TestBoard } from "./support/board.ts"

const ROOT = resolve(import.meta.dir, "..")

const runCli = async (args: ReadonlyArray<string>, env: Record<string, string> = {}) => {
  const proc = Bun.spawn([process.execPath, "--no-env-file", "packages/cli/src/main.ts", ...args], {
    cwd: ROOT,
    env: cleanEnv(env),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code, stdout, stderr }
}

const prd = `# Export\n\n## Goal\nRetry failed exports.\n\n## Gate\nnone\n\n## Tasks\n| id | what | files | after | agent |\n|---|---|---|---|---|\n| T1 | Add retry | src/retry.ts | - | claude |\n`

describe("CLI direct mode, config.toml, remote gateway mode, --skill, and board mint", () => {
  let tb: TestBoard
  let gwServer: ReturnType<typeof Bun.serve>
  let gwDispose: () => Promise<void>
  let botTok: string
  let ownerTok: string

  beforeAll(async () => {
    tb = await startTestBoard()
    const built = await Effect.runPromise(
      Effect.gen(function*() {
        const bot = yield* issueBotToken({ role: "implementer", project: "cliapp", machine: "bot-1" })
        const owner = yield* issueBotToken({ role: "owner", machine: "laptop" })
        const g = yield* makeGateway({
          boardUrl: tb.url,
          boardToken: Redacted.make(tb.gatewayToken),
          ownerBoardToken: Redacted.make(tb.gatewayOwnerToken),
          log: () => {},
        })
        return { bot: Redacted.value(bot.plaintext), owner: Redacted.value(owner.plaintext), g }
      }).pipe(Effect.provide(BotTokenStore.memoryLayer)),
    )
    botTok = built.bot
    ownerTok = built.owner
    gwDispose = built.g.dispose
    gwServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => built.g.fetch(req, "127.0.0.1") })
  })

  afterAll(async () => {
    await gwServer.stop(true)
    await gwDispose()
    await tb.close()
  })

  test("--skill prints skill/SKILL.md verbatim and board mint prints valid entry", async () => {
    const sk = await runCli(["--skill"])
    expect(sk.code, sk.stderr).toBe(0)
    expect(sk.stdout.trim()).toBe(readFileSync(resolve(ROOT, "skill/SKILL.md"), "utf8").trim())

    const minted = await runCli(["board", "mint", "gw", "--can", '{"p/": "all"}', "--json"])
    expect(minted.code, minted.stderr).toBe(0)
    const parsed = JSON.parse(minted.stdout) as { name: string; token: string; hash: string }
    expect(parsed.name).toBe("gw")
    expect(parsed.hash).toMatch(/^[0-9a-f]{64}$/)
  })

  test("reads config.toml with $ENV_VAR expansion and formats --json errors on stderr", async () => {
    const xdg = tempDir("ab-cfg")
    mkdirSync(join(xdg, "agent-board"), { recursive: true })
    writeFileSync(
      join(xdg, "agent-board", "config.toml"),
      `url = "${tb.url}"\ntoken = "$MY_BOARD_TOK"\n`,
      "utf8",
    )
    const list = await runCli(["project", "list", "--json"], { XDG_CONFIG_HOME: xdg, MY_BOARD_TOK: tb.ownerToken })
    expect(list.code, list.stderr).toBe(0)
    expect(JSON.parse(list.stdout)).toEqual([])

    const bad = await runCli(["approve", "missing-project", "--json"], { XDG_CONFIG_HOME: xdg, MY_BOARD_TOK: tb.ownerToken })
    expect(bad.code).not.toBe(0)
    expect(JSON.parse(bad.stderr.trim())).toMatchObject({ error: { tag: "NotAllowed" } })
  })

  test("direct mode and remote gateway mode end-to-end", async () => {
    const directOwner = { BOARD_URL: tb.url, BOARD_TOKEN: tb.ownerToken }
    const gwUrl = `http://127.0.0.1:${gwServer.port}`
    const remoteOwner = { AGENT_BOARD_URL: gwUrl, AGENT_BOARD_TOKEN: ownerTok }
    const remoteBot = { AGENT_BOARD_URL: gwUrl, AGENT_BOARD_TOKEN: botTok }

    expect((await runCli(["project", "new", "cliapp"], directOwner)).code).toBe(0)
    expect((await runCli(["prd", "update", prd, "--project", "cliapp", "--version", "0", "--reason", "init"], directOwner)).code).toBe(0)

    const plan = await runCli(["plan", "show", "cliapp", "--json"], remoteOwner)
    expect(plan.code, plan.stderr).toBe(0)
    expect(JSON.parse(plan.stdout).problems).toEqual([])

    const approved = await runCli(["approve", "cliapp", "--json"], remoteOwner)
    expect(approved.code, approved.stderr).toBe(0)
    const approvedData = JSON.parse(approved.stdout) as { tasks: Array<{ id: string }> }
    expect(approvedData.tasks.length).toBe(1)

    const claimed = await runCli(["claim", "--json"], remoteBot)
    expect(claimed.code, claimed.stderr).toBe(0)
    const taskId = (JSON.parse(claimed.stdout) as { task: { id: string } }).task.id

    expect((await runCli(["renew", "--task", taskId], remoteBot)).code).toBe(0)
    expect((await runCli(["thread", taskId, "--json"], remoteBot)).code).toBe(0)
    expect((await runCli(["done", "Opened https://github.com/acme/cliapp/pull/9 at 99aabbcc", "--task", taskId], remoteBot)).code).toBe(0)

    const rep = await runCli(["report", "cliapp", "--json"], directOwner)
    expect(rep.code, rep.stderr).toBe(0)
    expect(JSON.parse(rep.stdout).rows[0].pr).toBe("https://github.com/acme/cliapp/pull/9")
  })
})
