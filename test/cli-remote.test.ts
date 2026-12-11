/**
 * Remote mode, end to end: `agent-board` as a cloud bot, with AGENT_BOARD_URL (a test gateway) and
 * AGENT_BOARD_TOKEN (a bot token), against a real VB board in memory. The same commands print the
 * same as in direct mode; the bot's role and project come from its token; a token is refused
 * outside its project; commands that only work beside the board say so.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Context, Effect, Layer, Option, Redacted } from "effect"
import { hashToken } from "@board/auth-token"
import { BotTokenStore, issue } from "@agent-board/bot-tokens"
import { Board, Claims, Entries, Intake, MessageId, protocolLayer, type Role, Talk, TaskId } from "@agent-board/protocol"
import { type Gateway, makeGateway } from "@agent-board/gateway"
import { commandPath, worksRemotely } from "../packages/cli/src/remote.ts"
import { sessionOf, World } from "./support/cli-world.ts"

// Each test runs several agent-board processes; a loaded machine needs more than 5 s.
setDefaultTimeout(30_000)

const P = "alpha"
const OTHER = "beta"
const GATEWAY_TOKEN = "cli-remote-gateway-token-".repeat(3)
const GATEWAY_CAN = { "p/": "all", "context/": ["read", "post", "react", "label"] }
/** The gateway's owner board token, for owner tokens' calls (the rules doc, a request, approve). */
const OWNER_BOARD_TOKEN = "cli-remote-owner-board-token-".repeat(3)
const OWNER_CAN = { main: ["read", "post", "label"], "p/": ["read", "post", "react", "label"], "context/": ["read", "post", "react", "label"] }

let w: World
let store: Context.Context<BotTokenStore>
let gw: Gateway
let server: ReturnType<typeof Bun.serve>
let gatewayUrl: string
let lines: Array<string> = []

/** A bot token for this role and project. */
const token = async (role: string, project?: string) => {
  const issued = await Effect.runPromise(issue({ role, project, machine: "cloud-1" }).pipe(Effect.provide(store)))
  return Redacted.value(issued.plaintext)
}

/** Run a protocol effect in this process as `role`, as a runner's session would. */
const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: string; project?: string } = {}) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(protocolLayer({ url: w.board.url, token: w.board.token }, {
      role,
      machine: "m1",
      project: Option.fromNullishOr(opts.project ?? (role === "owner" || role === "orchestrator" ? undefined : P)),
      task: Option.map(Option.fromNullishOr(opts.task), TaskId.make),
    }))) as Effect.Effect<A, E>,
  )

/** The owner's request, triaged by the orchestrator, gives a lead task in P, which the lead claims. */
const leadTask = async (text: string) => {
  const posted = await as("owner", Talk.use((t) => t.request(text)))
  await as("orchestrator", Intake.use((i) => i.thread(MessageId.make(posted.id))))
  const orch = await as("orchestrator", Claims.use((c) => c.next(["orchestrator"])))
  if (Option.isNone(orch)) throw new Error("no orchestrator task")
  const req = orch.value.task.id
  await as("orchestrator", Talk.use((t) => t.triage({ intent: "work", summary: text, projects: [P] })), { task: req })
  const lead = await as("orchestrator", Talk.use((t) => t.assign({ to: "lead", brief: `lead: ${text}`, project: P })), { task: req })
  await as("orchestrator", Talk.use((t) => t.wait()), { task: req })
  const claimed = await as("lead", Claims.use((c) => c.next(["lead"], { projects: [P] })))
  if (Option.isNone(claimed) || claimed.value.task.id !== lead.id) throw new Error("the lead did not get its task")
  return lead.id
}

/** The environment of a bot's machine: the gateway and its token, no config file. */
const bot = (botToken: string, extra: Record<string, string> = {}) => ({
  AGENT_BOARD_URL: gatewayUrl,
  AGENT_BOARD_TOKEN: botToken,
  XDG_CONFIG_HOME: join(w.dir, "bot-cfg"),
  ...extra,
})

let implToken: string
let leadId: string
let first: string
let second: string

beforeAll(async () => {
  const hash = await Effect.runPromise(hashToken(GATEWAY_TOKEN))
  const ownerHash = await Effect.runPromise(hashToken(OWNER_BOARD_TOKEN))
  w = new World("remote", {
    projects: [P, OTHER],
    boardEnv: {
      BOARD_TOKENS: JSON.stringify({
        [hash]: { id: "token:agent:gateway", handle: "gateway", can: GATEWAY_CAN },
        [ownerHash]: { id: "token:agent:gateway-owner", handle: "gateway-owner", can: OWNER_CAN },
      }),
    },
  })
  await w.setup()
  mkdirSync(join(w.dir, "bot-cfg"))
  store = await Effect.runPromise(Layer.build(BotTokenStore.layerMemory).pipe(Effect.scoped))
  gw = makeGateway(
    {
      board: { url: w.board.url, token: Redacted.make(GATEWAY_TOKEN), ownerToken: Redacted.make(OWNER_BOARD_TOKEN) },
      limits: { postingPerMinute: 100 },
      // The shipped [routes] and pipeline, as this test machine's config has them.
      releasePlan: {
        routes: { build: { web: "devin-cloud", backend: "claude" }, verify: "claude", review: "codex" },
        order: ["intake", "build", "verify", "review", "ship", "learn"],
      },
      log: (line) => lines.push(line),
    },
    Layer.succeedContext(store),
  )
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, srv) => gw.fetch(req, srv.requestIP(req)?.address) })
  gatewayUrl = `http://127.0.0.1:${server.port}`
  implToken = await token("implementer", P)

  leadId = await leadTask("add retry")
  first = (await as("lead", Talk.use((t) => t.assign({ to: "implementer", brief: "add retry to the client" })), { task: leadId })).id
  second = (await as("lead", Talk.use((t) => t.assign({ to: "implementer", brief: "document the retry" })), { task: leadId })).id
}, 60_000)

afterAll(async () => {
  server?.stop(true)
  await gw?.dispose()
  w?.close()
})

describe("remote mode: the same commands, the same output", () => {
  test("inbox, thread and tree print the same through the gateway as on the board, plain and --json", async () => {
    const direct = sessionOf(w, "implementer", P)
    for (const args of [["inbox"], ["inbox", "--json"], ["thread", first], ["thread", first, "--json"]]) {
      const local = await w.ab(args, direct)
      const remote = await w.ab(args, bot(implToken))
      expect(local.code).toBe(0)
      expect(remote).toEqual(local)
    }
    const inbox = await w.ok(["inbox"], bot(implToken))
    expect(inbox).toContain(`#${first} assign lead→implementer [${P}] ready: add retry to the client`)
    expect(inbox).toContain(`#${second} `)

    const leadToken = await token("lead", P)
    for (const args of [["tree", P], ["tree", P, "--json"]]) {
      const local = await w.ab(args, sessionOf(w, "lead", P))
      expect(local.code).toBe(0)
      expect(await w.ab(args, bot(leadToken))).toEqual(local)
    }
    // Every call was the bot's, through the gateway, and the token is never in its log.
    expect(lines.some((l) => JSON.parse(l).verb === "inbox" && JSON.parse(l).role === "implementer")).toBe(true)
    expect(lines.join("\n")).not.toContain(implToken)
  })

  test("done prints the same: a session's task on the board, a claimed task through the gateway", async () => {
    // Direct: the runner claimed the first task for a session, which closes it.
    const claimed = await as("implementer", Claims.use((c) => c.next(["implementer"], { projects: [P] })))
    expect(Option.map(claimed, (c) => c.task.id)).toEqual(Option.some(TaskId.make(first)))
    const local = await w.ab(["done", "retry added"], sessionOf(w, "implementer", P, first))

    // Remote: the bot claims the next one itself, and closes it by id.
    const got = await w.ok(["claim"], bot(implToken))
    expect(got).toContain(`claimed #${second} assign lead→implementer [${P}] claimed: document the retry`)
    const remote = await w.ab(["done", "retry documented", "--task", second], bot(implToken))
    expect(local.code).toBe(0)
    expect(remote).toEqual(local)
    expect(remote.stdout).toBe("done: your task is closed; stop work on it now\n")

    const states = await Promise.all([first, second].map((id) => as("owner", Board.use((b) => b.task(TaskId.make(id))))))
    expect(states.map((t) => t.state)).toEqual(["completed", "completed"])
    expect(await w.ok(["thread", second], bot(implToken))).toContain("retry documented")
    // Nothing is left for the bot.
    expect(await w.ok(["claim"], bot(implToken))).toBe("nothing is ready for you\n")
  })

  test("done with no task named says how to name it", async () => {
    const r = await w.ab(["done", "x"], bot(implToken))
    expect(r.code).toBe(1)
    expect(r.stderr).toContain("name the task with --task <id> (the one agent-board claim gave you)")
  })
})

describe("remote mode: who the bot is comes from its token", () => {
  test("AGENT_BOARD_ROLE and AGENT_BOARD_PROJECT in the environment change nothing", async () => {
    const plain = await w.ok(["inbox", "--json"], bot(implToken))
    const posing = await w.ok(["inbox", "--json"], bot(implToken, { AGENT_BOARD_ROLE: "orchestrator", AGENT_BOARD_PROJECT: OTHER }))
    expect(posing).toBe(plain)
  })

  test("a token scoped to another project is refused there, with a clear message", async () => {
    const outsider = await token("implementer", OTHER)
    const thread = await w.ab(["thread", first], bot(outsider))
    expect(thread.code).toBe(1)
    expect(thread.stderr).toBe(`agent-board: thread refused: #${first} is not a task in project ${OTHER}, which this token works in\n`)

    const outsideLead = await token("lead", OTHER)
    const tree = await w.ab(["tree", P], bot(outsideLead))
    expect(tree.code).toBe(1)
    expect(tree.stderr).toBe(`agent-board: tree refused: tree: this token works in project ${OTHER}, not ${P}\n`)

    const json = await w.ab(["thread", first, "--json"], bot(outsider))
    expect(JSON.parse(json.stderr)).toEqual({ error: { tag: "OutOfScope", reason: `thread refused: #${first} is not a task in project ${OTHER}, which this token works in` } })
    // And it sees nothing of P's.
    expect(await w.ok(["inbox"], bot(outsider))).toBe("nothing waits for you\n")
  })

  test("an unknown token is refused, naming where it came from but never the token", async () => {
    const wrong = "abt_" + "x".repeat(43)
    const r = await w.ab(["inbox"], bot(wrong))
    expect(r.code).toBe(1)
    expect(r.stderr).toContain(`the gateway at ${gatewayUrl} refused this bot token (AGENT_BOARD_TOKEN)`)
    expect(r.stderr).not.toContain(wrong)
  })
})

describe("remote mode: context", () => {
  test("remember goes to the token's project, for its role; context show prints it as direct mode does", async () => {
    const r = await w.ab(["remember", "the tests need bun --no-env-file"], bot(implToken))
    expect(r).toMatchObject({ code: 0, stdout: `remembered in ${P} for implementer\n` })
    for (const args of [["context", "show"], ["context", "show", "--json"]]) {
      const local = await w.ab(args, sessionOf(w, "implementer", P))
      expect(local.code).toBe(0)
      expect(await w.ab(args, bot(implToken))).toEqual(local)
    }
    expect(await w.ok(["context", "show"], bot(implToken))).toContain("(for implementer): the tests need bun --no-env-file")
    const elsewhere = await w.ab(["context", "show", "--project", OTHER], bot(implToken))
    expect(elsewhere.stderr).toBe(`agent-board: context refused: context: this token works in project ${P}, not ${OTHER}\n`)
  })
})

describe("remote mode: the PRD and the rules doc", () => {
  test("prd show, update and append go through the gateway and print as direct mode does; a stale write is refused", async () => {
    const leadToken = await token("lead", P)
    const draft = join(w.dir, "prd-draft.md")
    writeFileSync(draft, "## Goal\n\nRetry the client.\n")
    const empty = await w.ab(["prd", "show"], bot(leadToken))
    expect(empty).toMatchObject({ code: 0, stdout: "", stderr: `no PRD for ${P} yet (v0): write one with prd update --version 0\n` })
    const first = await w.ab(["prd", "update", "--file", draft, "--version", "0", "--reason", "first draft"], bot(leadToken))
    expect(first.code).toBe(0)
    expect(first.stdout).toStartWith(`PRD of ${P} v0 → v1`)
    const appended = await w.ab(["prd", "append", "Log", "found the flaky test", "--version", "1", "--json"], bot(implToken))
    expect(JSON.parse(appended.stdout)).toMatchObject({ project: P, doc: "prd", from: 1, version: 2 })
    for (const args of [["prd", "show"], ["prd", "show", "--json"]]) {
      const local = await w.ab(args, sessionOf(w, "implementer", P))
      expect(local.code).toBe(0)
      expect(await w.ab(args, bot(implToken))).toEqual(local)
    }
    expect(await w.ok(["prd", "show"], bot(implToken))).toContain("## Log\n\nfound the flaky test")
    const stale = await w.ab(["prd", "update", "--file", draft, "--version", "1", "--reason", "late", "--json"], bot(leadToken))
    expect(stale.code).toBe(1)
    expect(JSON.parse(stale.stderr).error.tag).toBe("StaleVersion")
    const elsewhere = await w.ab(["prd", "show", "--project", OTHER], bot(leadToken))
    expect(elsewhere.stderr).toBe(`agent-board: prd_show refused: prd_show: this token works in project ${P}, not ${OTHER}\n`)
  })

  test("rules show prints as direct mode does; rules update is the owner's: a bot's is refused, an owner token's lands", async () => {
    for (const args of [["rules", "show"], ["rules", "show", "--json"]]) {
      const local = await w.ab(args, sessionOf(w, "implementer", P))
      expect(local.code).toBe(0)
      expect(await w.ab(args, bot(implToken))).toEqual(local)
    }
    const version = JSON.parse(await w.ok(["rules", "show", "--json"], bot(implToken))).version as number
    const rules = join(w.dir, "rules.md")
    writeFileSync(rules, "## Rules\n\n- Branch per task.\n")
    const update = ["rules", "update", "--file", rules, "--version", String(version), "--reason", "branch rule"]
    const refused = await w.ab(update, bot(await token("lead", P)))
    expect(refused).toMatchObject({ code: 1, stdout: "" })
    expect(refused.stderr).toBe("agent-board: rules_update refused: rules_update is the owner's: only an owner token may call it\n")
    const owner = await w.ab(update, bot(await token("owner")))
    expect(owner.code).toBe(0)
    expect(owner.stdout).toStartWith(`rules doc of the org v${version} → v${version + 1}`)
    expect(await w.ok(["rules", "show"], bot(implToken))).toContain("- Branch per task.")
  })
})

describe("remote mode: the owner's release show and approve", () => {
  test("release show prints as direct mode does; approve goes through the gateway with an owner token, and a bot's is refused", async () => {
    const prd = [
      "## Goal *", "", "Retry the sync.", "", "## Decisions *", "", "- Decided: 3 tries.", "", "## Tasks *", "",
      "| id | what | files | after | agent |", "|----|------|-------|-------|-------|",
      "| T1 | Retry loop | backend/sync.ts | - | |", "| T2 | Retry note | web/notes.tsx | T1 | |", "",
    ].join("\n")
    const doc = await as("lead", Entries.use((e) => e.doc({ project: OTHER })), { project: OTHER })
    await as("lead", Entries.use((e) => e.docUpdate({ project: OTHER }, prd, doc.version, "plan")), { project: OTHER })
    const owner = await token("owner")
    for (const args of [["release", "show", OTHER], ["release", "show", OTHER, "--json"]]) {
      const local = await w.ab(args)
      expect(local.code).toBe(0)
      expect(await w.ab(args, bot(owner))).toEqual(local)
    }
    expect(await w.ok(["release", "show", OTHER], bot(owner))).toContain("Retry the sync.")
    const refused = await w.ab(["approve", OTHER], bot(await token("lead", OTHER)))
    expect(refused.stderr).toBe("agent-board: approve refused: approve is the owner's: only an owner token may call it\n")
    const approved = await w.ab(["approve", OTHER, "--agent", "T2=grok-cloud"], bot(owner))
    expect(approved.code).toBe(0)
    expect(approved.stdout).toMatch(new RegExp(`^approved ${OTHER} at PRD v\\d+\nbuild T1 #\\d+ → claude\nbuild T2 #\\d+ → grok-cloud\n`))
    const again = await w.ab(["approve", OTHER], bot(owner))
    expect(again.code).toBe(1)
    expect(again.stderr).toContain("approved already")
  })
})

describe("remote mode: local-only commands", () => {
  test("runner, up, map, board serve, token and the rest say they need the board's machine, and do nothing", async () => {
    for (const args of [["runner"], ["up"], ["map"], ["board", "serve"], ["token", "list"], ["gateway", "serve"], ["request", "x"], ["setting", "set", "repo", "x"]]) {
      const r = await w.ab(args, bot(implToken))
      expect(r.code).toBe(1)
      expect(r.stdout).toBe("")
      expect(r.stderr).toContain(`agent-board: ${args.slice(0, 2).join(" ")} works only with the board on its own machine; this agent-board is in remote mode (AGENT_BOARD_URL)`)
      expect(r.stderr).toContain("inbox, thread, tree, claim, renew, assign, ask, answer, done, fail, wait, cancel, remember, context show")
    }
    // Help still works.
    expect((await w.ab(["runner", "--help"], bot(implToken))).code).toBe(0)
  })

  test("claim and renew are remote mode's: beside the board, the runner claims", async () => {
    const r = await w.ab(["claim"], sessionOf(w, "implementer", P))
    expect(r.code).toBe(1)
    expect(r.stderr).toContain("claim is for a cloud bot in remote mode")
  })

  test("which commands work remotely", () => {
    expect(commandPath(["context", "show", "--json"])).toBe("context show")
    expect(commandPath(["board", "serve", "--port", "1"])).toBe("board serve")
    expect(commandPath(["inbox", "--json"])).toBe("inbox")
    expect(commandPath(["map", "--help"])).toBeUndefined()
    expect(commandPath([])).toBeUndefined()
    for (const ok of ["inbox", "thread 12", "done x", "context show", "context", "prd show", "prd append", "rules update", "skill show", "prd", "release show", "approve"]) {
      expect(worksRemotely(ok)).toBe(true)
    }
    for (const no of ["runner", "up", "map", "board serve", "token new", "context remove", "context history", "role show", "config show", "skill list"]) {
      expect(worksRemotely(no)).toBe(false)
    }
  })
})

describe("remote mode from the config file", () => {
  test("[remote] url and token (as $NAME) work as AGENT_BOARD_URL and AGENT_BOARD_TOKEN do", async () => {
    const cfg = join(w.dir, "bot-cfg-file")
    mkdirSync(join(cfg, "agent-board"), { recursive: true })
    writeFileSync(join(cfg, "agent-board", "config.toml"), `[remote]\nurl = "${gatewayUrl}/"\ntoken = "$BOT_TOKEN"\n`, { mode: 0o600 })
    const env = { XDG_CONFIG_HOME: cfg, BOT_TOKEN: implToken }
    expect(await w.ok(["inbox", "--json"], env)).toBe(await w.ok(["inbox", "--json"], bot(implToken)))
    const up = await w.ab(["up"], env)
    expect(up.stderr).toContain("remote mode ([remote] in config.toml)")
    const missing = await w.ab(["inbox"], { XDG_CONFIG_HOME: cfg })
    expect(missing.stderr).toContain("[remote] token: $BOT_TOKEN, which is not set in this environment")
  })
})
