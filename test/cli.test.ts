import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs"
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
        const bot = yield* issueBotToken({ role: "builder", project: "cliapp", machine: "bot-1" })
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

    const wrongAgent = await runCli(["claim", "--agent", "devin", "--json"], remoteBot)
    expect(wrongAgent.code, wrongAgent.stderr).toBe(0)
    expect(JSON.parse(wrongAgent.stdout)).toEqual({ task: null })

    const claimed = await runCli(["claim", "--phase", "build", "--agent", "claude", "--json"], remoteBot)
    expect(claimed.code, claimed.stderr).toBe(0)
    const taskId = (JSON.parse(claimed.stdout) as { task: { id: string } }).task.id

    expect((await runCli(["renew", "--task", taskId], remoteBot)).code).toBe(0)
    expect((await runCli(["thread", taskId, "--json"], remoteBot)).code).toBe(0)
    expect((await runCli(["done", "Opened https://github.com/acme/cliapp/pull/9 at 99aabbcc", "--task", taskId], remoteBot)).code).toBe(0)

    const rep = await runCli(["report", "cliapp", "--json"], directOwner)
    expect(rep.code, rep.stderr).toBe(0)
    expect(JSON.parse(rep.stdout).rows[0].pr).toBe("https://github.com/acme/cliapp/pull/9")

    // Direct mode supports AGENT_BOARD_PHASE (inferring verifier role) and --phase/--agent filters
    const directVerifyInbox = await runCli(["inbox", "--project", "cliapp", "--json"], {
      ...directOwner,
      AGENT_BOARD_PHASE: "verify",
    })
    expect(directVerifyInbox.code, directVerifyInbox.stderr).toBe(0)
    expect((JSON.parse(directVerifyInbox.stdout) as Array<{ phase: string; for: string }>).map((t) => [t.phase, t.for])).toEqual([
      ["verify", "verifier"],
    ])

    const directReviewClaim = await runCli(["claim", "--project", "cliapp", "--phase", "review", "--json"], {
      ...directOwner,
      AGENT_BOARD_ROLE: "reviewer",
    })
    expect(directReviewClaim.code, directReviewClaim.stderr).toBe(0)
    expect(JSON.parse(directReviewClaim.stdout)).toEqual({ task: null })

    const directVerifyClaim = await runCli(["claim", "--project", "cliapp", "--json"], {
      ...directOwner,
      AGENT_BOARD_PHASE: "verify",
    })
    expect(directVerifyClaim.code, directVerifyClaim.stderr).toBe(0)
    expect(JSON.parse(directVerifyClaim.stdout).task.phase).toBe("verify")
  })

  test("skill setup, status, show, remove, conflict detection, and Claude symlink", async () => {
    const fakeHome = tempDir("ab-skill-home")
    mkdirSync(join(fakeHome, ".claude"), { recursive: true })
    mkdirSync(join(fakeHome, ".codex"), { recursive: true })
    const env = { HOME: fakeHome }

    // show matches skill/SKILL.md
    const shown = await runCli(["skill", "show"], env)
    expect(shown.code, shown.stderr).toBe(0)
    expect(shown.stdout.trim()).toBe(readFileSync(resolve(ROOT, "skill/SKILL.md"), "utf8").trim())

    // show <name> prints a phase skill or its closing doc verbatim, and refuses an unknown name
    for (const [name, file] of [["phase-build", "skill/phase-build/SKILL.md"], ["phase-review-closing", "skill/phase-review/closing.md"]] as const) {
      const guide = await runCli(["skill", "show", name], env)
      expect(guide.code, guide.stderr).toBe(0)
      expect(guide.stdout.trim()).toBe(readFileSync(resolve(ROOT, file), "utf8").trim())
    }
    expect((await runCli(["skill", "show", "phase-ship"], env)).code).not.toBe(0)

    // status starts missing
    const st0 = await runCli(["skill", "status", "--json"], env)
    expect(st0.code, st0.stderr).toBe(0)
    expect(JSON.parse(st0.stdout).every((r: { state: string }) => r.state === "missing")).toBe(true)

    // dry-run makes no writes
    const dry = await runCli(["skill", "setup", "--dry-run", "--json"], env)
    expect(dry.code, dry.stderr).toBe(0)
    expect(existsSync(join(fakeHome, ".agents/skills/agent-board/SKILL.md"))).toBe(false)

    // setup installs stub in ~/.agents/skills and symlinks ~/.claude/skills/agent-board
    const up = await runCli(["skill", "setup", "--json"], env)
    expect(up.code, up.stderr).toBe(0)
    const stubPath = join(fakeHome, ".agents/skills/agent-board/SKILL.md")
    const claudeLink = join(fakeHome, ".claude/skills/agent-board")
    expect(existsSync(stubPath)).toBe(true)
    expect(readFileSync(stubPath, "utf8")).toContain('agent-board-stub: "1"')
    expect(lstatSync(claudeLink).isSymbolicLink()).toBe(true)
    expect(readlinkSync(claudeLink)).toBe("../../.agents/skills/agent-board")

    // setup also installs one user-invoked stub per phase, each pointing at its own guide
    const phases = ["plan", "build", "verify", "review", "learn"].map((p) => `phase-${p}`)
    for (const phase of phases) {
      const stub = readFileSync(join(fakeHome, ".agents/skills", phase, "SKILL.md"), "utf8")
      expect(stub).toContain(`name: ${phase}\n`)
      expect(stub).toContain("disable-model-invocation: true")
      expect(stub).toContain(`agent-board skill show ${phase}`)
      expect(readFileSync(join(fakeHome, ".agents/skills", phase, "agents/openai.yaml"), "utf8")).toContain("allow_implicit_invocation: false")
      expect(readlinkSync(join(fakeHome, ".claude/skills", phase))).toBe(`../../.agents/skills/${phase}`)
    }

    // second setup is idempotent (all current)
    const up2 = await runCli(["skill", "setup", "--json"], env)
    expect(up2.code, up2.stderr).toBe(0)
    expect(JSON.parse(up2.stdout).results.every((r: { action: string }) => r.action === "current")).toBe(true)

    // status reports current for both Claude and Codex
    const st1 = await runCli(["skill", "status", "--json"], env)
    expect(st1.code, st1.stderr).toBe(0)
    expect(JSON.parse(st1.stdout).every((r: { state: string }) => r.state === "current")).toBe(true)

    // unmanaged skill causes conflict unless --force is passed
    writeFileSync(stubPath, "---\nname: agent-board\n---\nHand-written\n", "utf8")
    const conflict = await runCli(["skill", "setup", "--json"], env)
    expect(conflict.code).not.toBe(0)
    expect(readFileSync(stubPath, "utf8")).toContain("Hand-written")

    const forced = await runCli(["skill", "setup", "--force", "--json"], env)
    expect(forced.code, forced.stderr).toBe(0)
    expect(readFileSync(stubPath, "utf8")).toContain('agent-board-stub: "1"')

    // remove cleans up both symlink and stub dir
    const rm = await runCli(["skill", "remove", "--json"], env)
    expect(rm.code, rm.stderr).toBe(0)
    expect(existsSync(stubPath)).toBe(false)
    expect(existsSync(claudeLink)).toBe(false)
    for (const phase of phases) {
      expect(existsSync(join(fakeHome, ".agents/skills", phase))).toBe(false)
      expect(existsSync(join(fakeHome, ".claude/skills", phase))).toBe(false)
    }
  })
})
