/**
 * The gateway, end to end, on this machine only: an in-memory board, the gateway in front of it, two
 * bot tokens for project `demo` (a lead and an implementer), and the bot-facing CLI compiled as a
 * release builds it. Each bot calls `inbox` through the compiled CLI and through an MCP client,
 * and the lead's token is then refused in project `other`.
 *
 *   bun --no-env-file scripts/gateway-demo.ts [--binary path/to/agent-board]
 *
 * Nothing here reads a .env, the real ~/.config or any real board or database: the board is VB's
 * in-memory backend, the tokens live in memory, and every CLI process gets a temp HOME and config.
 * Tokens are printed only by id.
 */
import { mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { Context, Effect, Exit, Layer, Option, Redacted, Scope } from "effect"
import { McpClient, McpProtocol, type McpSchema } from "effect/ai"
import { FetchHttpClient } from "effect/http"
import { hashToken } from "@board/auth-token"
import { BotTokenStore, issue } from "@agent-board/bot-tokens"
import { Claims, TakeIn, MessageId, protocolLayer, type Role, Talk, TaskId } from "@agent-board/protocol"
import { makeGateway } from "@agent-board/gateway"
import { World } from "../test/support/cli-world.ts"

const { values } = parseArgs({ options: { binary: { type: "string" } } })

const say = (line = "") => console.log(line)
const step = (title: string) => say(`\n== ${title}`)

/** The compiled CLI for this machine, as scripts/release.ts builds it (or the one given). */
const compiled = async (dir: string): Promise<string> => {
  if (values.binary) return values.binary
  const out = join(dir, "agent-board")
  const proc = Bun.spawn(
    [
      process.execPath, "build", "--compile", "--minify",
      "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
      join(import.meta.dir, "../packages/cli/src/main.ts"), "--outfile", out,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
  if (code !== 0) throw new Error(`bun build --compile failed:\n${err}`)
  return out
}

const P = "demo"
const OTHER = "other"
const GATEWAY_TOKEN = `demo-gateway-${crypto.randomUUID()}`
const GATEWAY_CAN = { "p/": "all", "context/": ["read", "post", "react", "label"] }

const w = new World("gateway-demo", { projects: [P, OTHER] })
let stop: Array<() => unknown> = [() => w.close()]

try {
  step("build the bot-facing CLI (bun build --compile, this machine's target)")
  const binDir = join(w.dir, "bin-bot")
  mkdirSync(binDir)
  const bin = await compiled(binDir)
  say(`$ agent-board --version\n${(await Bun.$`${bin} --version`.text()).trim()}`)

  step("an in-memory board, projects demo and other, and the gateway in front of it")
  const hash = await Effect.runPromise(hashToken(GATEWAY_TOKEN))
  // The board knows the gateway's own agent token (no `main` in its can), as docs/gateway.md sets it up.
  w.board.close()
  w.board = (await import("../test/support/cli-board.ts")).serveBoard({
    BOARD_TOKENS: JSON.stringify({ [hash]: { id: "token:agent:gateway", handle: "gateway", can: GATEWAY_CAN } }),
  })
  await w.setup()
  const store = await Effect.runPromise(Layer.build(BotTokenStore.layerMemory).pipe(Effect.scoped))
  const log: Array<string> = []
  const gw = makeGateway(
    { board: { url: w.board.url, token: Redacted.make(GATEWAY_TOKEN) }, log: (line) => log.push(line) },
    Layer.succeedContext(store as Context.Context<BotTokenStore>),
  )
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, srv) => gw.fetch(req, srv.requestIP(req)?.address) })
  stop = [() => server.stop(true), () => gw.dispose(), ...stop]
  const gatewayUrl = `http://127.0.0.1:${server.port}`
  say(`board   ${w.board.url} (memory)`)
  say(`gateway ${gatewayUrl}  (/v1/<verb>, /mcp, /healthz)`)

  /** Run a protocol effect as a local role (the owner and orchestrator stay beside the board). */
  const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: string; project?: string } = {}) =>
    Effect.runPromise(
      effect.pipe(Effect.provide(protocolLayer({ url: w.board.url, token: w.board.token }, {
        role,
        machine: "m1",
        project: Option.fromNullishOr(opts.project),
        task: Option.map(Option.fromNullishOr(opts.task), TaskId.make),
      }))) as Effect.Effect<A, E>,
    )

  /** The owner asks; the orchestrator triages it to `project` and assigns its lead. The lead task's id. */
  const leadTask = async (text: string, project: string) => {
    const posted = await as("owner", Talk.use((t) => t.request(text)))
    await as("orchestrator", TakeIn.use((i) => i.thread(MessageId.make(posted.id))))
    const orch = await as("orchestrator", Claims.use((c) => c.next(["orchestrator"])))
    if (Option.isNone(orch)) throw new Error("no orchestrator task")
    const req = orch.value.task.id
    await as("orchestrator", Talk.use((t) => t.triage({ intent: "work", summary: text, projects: [project] })), { task: req })
    const lead = await as("orchestrator", Talk.use((t) => t.assign({ to: "lead", brief: text, project })), { task: req })
    await as("orchestrator", Talk.use((t) => t.wait()), { task: req })
    return lead.id
  }

  step("the owner's work: a lead task in demo, another in other")
  const demoLead = await leadTask("add a retry to the demo client", P)
  const otherLead = await leadTask("rename the other service", OTHER)
  say(`#${demoLead} for demo's lead, #${otherLead} for other's lead`)

  step("issue bot tokens (agent-board token new, here in memory)")
  const tokenFor = async (role: string, project: string, machine: string) => {
    const issued = await Effect.runPromise(issue({ role, project, machine }).pipe(Effect.provide(store as Context.Context<BotTokenStore>)))
    say(`${issued.token.id}  role ${role}, project ${project}, machine ${machine}`)
    return Redacted.value(issued.plaintext)
  }
  const leadToken = await tokenFor("lead", P, "devin-1")
  const implToken = await tokenFor("implementer", P, "grok-1")

  // A bot's machine: the gateway URL and its token, an empty config, nothing else.
  const botHome = join(w.dir, "bot-home")
  mkdirSync(botHome)
  const bot = async (who: string, token: string, args: ReadonlyArray<string>) => {
    const proc = Bun.spawn([bin, ...args], {
      cwd: botHome,
      env: { PATH: "/usr/bin:/bin", HOME: botHome, XDG_CONFIG_HOME: join(botHome, ".config"), AGENT_BOARD_URL: gatewayUrl, AGENT_BOARD_TOKEN: token },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    say(`${who}$ agent-board ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`)
    for (const line of (stdout + stderr).trimEnd().split("\n")) if (line) say(`  ${line}`)
    if (code !== 0) say(`  (exit ${code})`)
    return { code, stdout, stderr }
  }

  /** Effect's MCP client on the gateway's /mcp over HTTP, signed in with `token`. */
  const mcp = async <A>(token: string, use: (client: McpClient.McpClient) => Effect.Effect<A, unknown, never>) => {
    const scope = Effect.runSync(Scope.make())
    try {
      return await Effect.runPromise(Effect.gen(function*() {
        const transport = yield* McpClient.http({ url: `${gatewayUrl}/mcp`, protocol: McpProtocol.v2025_11_25, headers: { authorization: `Bearer ${token}` } })
        const client = yield* McpClient.make({ name: "gateway-demo", version: "0.0.0" }).pipe(Effect.provideService(McpClient.Transport, transport))
        return yield* use(client)
      }).pipe(Scope.provide(scope), Effect.provide(FetchHttpClient.layer)) as Effect.Effect<A>)
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  }
  const call = (client: McpClient.McpClient, name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ tool: { name, inputSchema: { type: "object" } } as unknown as McpSchema.Tool, arguments: args }).pipe(
      Effect.map((r) => ({ isError: r.isError === true, text: (r.content as ReadonlyArray<{ text: string }>).map((c) => c.text).join("") })),
    )
  const showTool = (who: string, name: string, args: Record<string, unknown>, r: { isError: boolean; text: string }) => {
    say(`${who} mcp> tools/call ${name} ${JSON.stringify(args)}${r.isError ? "  (isError)" : ""}`)
    let body: unknown = r.text
    try {
      body = JSON.parse(r.text)
    } catch {}
    const brief = Array.isArray(body)
      ? body.map((t: any) => `#${t.id} ${t.kind} ${t.from}→${t.for} [${t.project?.value ?? t.project ?? ""}] ${t.state}: ${t.brief}`)
      : [JSON.stringify(body)]
    for (const line of brief.length > 0 ? brief : ["[] (nothing open)"]) say(`  ${line}`)
  }

  step("the lead bot's inbox, through the compiled CLI and through an MCP client (streamable HTTP at /mcp)")
  await bot("lead", leadToken, ["inbox"])
  await mcp(leadToken, (client) => Effect.gen(function*() {
    say(`lead mcp> initialize → instructions: ${client.instructions?.split("\n")[0] ?? "(none)"}`)
    const tools = yield* client.listTools()
    say(`lead mcp> tools/list → ${tools.map((t) => t.name).join(", ")}`)
    showTool("lead", "inbox", {}, yield* call(client, "inbox"))
  }))

  step("the lead bot claims its task and assigns the implementer (compiled CLI)")
  await bot("lead", leadToken, ["claim"])
  await bot("lead", leadToken, ["assign", "implementer", "add exponential backoff to client.ts", "--task", demoLead])

  step("the implementer bot's inbox, through the compiled CLI and through MCP")
  await bot("impl", implToken, ["inbox"])
  await mcp(implToken, (client) => Effect.gen(function*() {
    showTool("impl", "inbox", {}, yield* call(client, "inbox"))
  }))

  step("the demo lead's token outside its project: refused")
  await bot("lead", leadToken, ["thread", otherLead])
  await bot("lead", leadToken, ["tree", OTHER])
  await bot("lead", leadToken, ["context", "show", "--project", OTHER])
  await mcp(leadToken, (client) => Effect.gen(function*() {
    showTool("lead", "thread", { task: otherLead }, yield* call(client, "thread", { task: otherLead }))
    showTool("lead", "tree", { project: OTHER }, yield* call(client, "tree", { project: OTHER }))
  }))
  step("and outside its role: the implementer claims its task but can't assign from it")
  const claimed = await bot("impl", implToken, ["claim"])
  const implTask = /claimed #(\d+)/.exec(claimed.stdout)?.[1] ?? "?"
  await bot("impl", implToken, ["assign", "reviewer", "review the backoff", "--task", implTask])

  step("the gateway's log (one line per call; token ids, never tokens)")
  for (const line of log) say(line)
  if (log.some((l) => l.includes(leadToken) || l.includes(implToken))) throw new Error("a token reached the log")
} finally {
  for (const s of stop) await s()
  rmSync(w.dir, { recursive: true, force: true })
}
