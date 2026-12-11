/**
 * One end-to-end world: a real VB board in this process (cli-board.ts), a temp XDG_CONFIG_HOME and
 * HOME, a machine set up with `init`, runner processes to start and kill, and every output kept so
 * a test can look for the token in all of it.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { Effect, Layer, Option } from "effect"
import { FetchHttpClient } from "effect/http"
import { Board, TakeIn, MessageId, protocolLayer, TaskId } from "@agent-board/protocol"
import { MAIN, runCliHere, type ServedBoard, serveBoard, tempDir, until } from "./cli-board.ts"
import { defaultMachine } from "../../packages/cli/src/settings.ts"

export { until }
export const AGENT = resolve(import.meta.dir, "stand-in.ts")
export const BUN = process.execPath

export interface Opt<A> { readonly _tag: "Some" | "None"; readonly value?: A }
export interface TaskJson {
  readonly id: string
  readonly kind: string
  readonly for: string
  readonly from: string
  readonly state: string
  readonly brief: string
  readonly channel: string
  readonly result: Opt<string>
  readonly parent: Opt<string>
  readonly project: Opt<string>
}
export interface TreeJson { readonly task: TaskJson; readonly children: ReadonlyArray<TreeJson> }
export interface ThreadJson {
  readonly task: TaskJson
  readonly messages: ReadonlyArray<{ readonly text: string; readonly from: string }>
}
export interface Event {
  readonly at: number
  readonly role: string
  readonly task: string
  readonly pid: number
  readonly cwd: string
  readonly what: string
  readonly [k: string]: unknown
}

export interface Result { readonly code: number; readonly stdout: string; readonly stderr: string }

export interface WorldOptions {
  readonly roles?: string
  readonly projects?: ReadonlyArray<string>
  readonly checkEvery?: number
  /** How to run agent-board; default bun main.ts from source. */
  readonly ab?: ReadonlyArray<string>
  /** Extra init flags. */
  readonly init?: ReadonlyArray<string>
  /** Skip init/mint/project new. */
  readonly bare?: boolean
  /** More of the board's environment: `BOARD_TOKENS`, for agent tokens. */
  readonly boardEnv?: Record<string, string>
}

export class World {
  board: ServedBoard
  dir: string
  out: string
  env: Record<string, string>
  abCmd: ReadonlyArray<string>
  outputs: Array<string> = []
  runners: Array<{ proc: ReturnType<typeof Bun.spawn>; logs: Promise<[string, string]> }> = []

  constructor(readonly name: string, readonly opts: WorldOptions = {}) {
    this.board = serveBoard(opts.boardEnv)
    this.dir = realpathSync(tempDir(`ab-${name}`))
    this.out = join(this.dir, "out")
    mkdirSync(this.out)
    mkdirSync(join(this.dir, "checkout"))
    mkdirSync(join(this.dir, "home"))
    this.abCmd = opts.ab ?? [BUN, "--no-env-file", MAIN]
    this.env = {
      PATH: `${join(this.dir, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: join(this.dir, "home"),
      TMPDIR: this.dir,
      XDG_CONFIG_HOME: join(this.dir, "cfg"),
      AGENT_BOARD_HOST: "headless",
      // Each claim looks for 1 s, not 20: a task a session gives back is claimed again at once.
      AGENT_BOARD_CLAIM_WAIT: "1",
    }
  }

  async setup() {
    const o = this.opts
    await this.ok([
      "init",
      "--url", this.board.url,
      "--token", this.board.token,
      "--machine", "m1",
      "--roles", o.roles ?? "orchestrator,lead,implementer,reviewer",
      "--agent", `${BUN} --no-env-file ${AGENT}`,
      "--log-dir", join(this.dir, "logs"),
      "--root", join(this.dir, "root"),
      "--check-every", String(o.checkEvery ?? 0.2),
      ...(o.init ?? []),
    ])
    for (const p of o.projects ?? ["demo"]) await this.ok(["project", "new", p])
    return this
  }

  async ab(args: ReadonlyArray<string>, extra: Record<string, string> = {}, cwd = this.dir): Promise<Result> {
    const proc = Bun.spawn([...this.abCmd, ...args], {
      cwd,
      env: { ...this.env, ...extra },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    this.outputs.push(stdout, stderr)
    return { code, stdout, stderr }
  }

  async ok(args: ReadonlyArray<string>, extra: Record<string, string> = {}): Promise<string> {
    const r = await this.ab(args, extra)
    if (r.code !== 0) throw new Error(`agent-board ${args.join(" ")} exited ${r.code}: ${r.stderr}`)
    return r.stdout
  }

  settings() {
    const file = Bun.TOML.parse(readFileSync(join(this.dir, "cfg", "agent-board", "config.toml"), "utf8")) as {
      token: string
      machine?: string
      url: string
    }
    return { ...file, machine: file.machine ?? defaultMachine() }
  }

  /** Start `agent-board runner` with the stand-in's environment. */
  startRunner(args: ReadonlyArray<string> = [], extra: Record<string, string> = {}) {
    const proc = Bun.spawn([...this.abCmd, "runner", ...args], {
      cwd: this.dir,
      env: {
        ...this.env,
        STANDIN_OUT: this.out,
        STANDIN_WORKDIR: join(this.dir, "checkout"),
        STANDIN_AB: JSON.stringify(this.abCmd),
        ...extra,
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const logs = Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
    ]) as Promise<[string, string]>
    const r = { proc, logs }
    this.runners.push(r)
    return r
  }

  async stopRunner(r: { proc: ReturnType<typeof Bun.spawn>; logs: Promise<[string, string]> }, signal: NodeJS.Signals = "SIGINT") {
    r.proc.kill(signal)
    await r.proc.exited
    const [stdout, stderr] = await r.logs
    this.outputs.push(stdout, stderr)
    this.runners = this.runners.filter((x) => x !== r)
    return { stdout, stderr }
  }

  /**
   * The owner starts a thread in main (the CLI's `request`), and the orchestrator's take-in watch takes it
   * in: by the runner when one runs, else here, as the runner would. Returns the task made for it.
   */
  async request(text: string): Promise<string> {
    const thread = (JSON.parse(await this.ok(["request", text, "--json"])) as { id: string }).id
    return this.taskFor(thread)
  }

  /** The replies in the owner's thread in main, which is the orchestrator's task, oldest first. */
  async ownerThread(task: string): Promise<ReadonlyArray<string>> {
    const layer = Board.layer({ url: this.board.url, token: this.board.token }).pipe(Layer.provide(FetchHttpClient.layer))
    const run = <A, E>(effect: Effect.Effect<A, E, Board>) => Effect.runPromise(effect.pipe(Effect.provide(layer)))
    return (await run(Board.use((b) => b.thread(MessageId.make(task))))).replies.map((m) => m.text)
  }

  /** The orchestrator's task for a thread in main (the thread itself), once the take-in watch has made it one. */
  async taskFor(thread: string): Promise<string> {
    const layer = protocolLayer({ url: this.board.url, token: this.board.token }, {
      role: "orchestrator",
      machine: this.settings().machine,
      project: Option.none(),
      task: Option.none(),
    })
    const run = <A, E>(effect: Effect.Effect<A, E, Board | TakeIn>) => Effect.runPromise(effect.pipe(Effect.provide(layer)))
    const isTask = () => run(Board.use((b) => b.task(TaskId.make(thread)))).then(() => true, () => false)
    if (this.runners.length === 0) await run(TakeIn.use((i) => i.thread(MessageId.make(thread))))
    await until(isTask, 15_000, `the orchestrator's task for #${thread}`)
    return thread
  }

  /**
   * `agent-board <args>` run in this process, as the owner: for the reads a test polls, so polling
   * does not start a bun process every 100 ms beside the sessions it waits on.
   */
  async read(args: ReadonlyArray<string>): Promise<string> {
    const r = await runCliHere(args, { env: this.env, cwd: this.dir })
    this.outputs.push(r.stdout, r.stderr)
    if (r.code !== 0) throw new Error(`agent-board ${args.join(" ")} exited ${r.code}: ${r.stderr}`)
    return r.stdout
  }

  async thread(id: string): Promise<ThreadJson> {
    return JSON.parse(await this.read(["thread", id, "--json"])) as ThreadJson
  }

  async tree(project: string): Promise<ReadonlyArray<TreeJson>> {
    return JSON.parse(await this.read(["tree", project, "--json"])) as ReadonlyArray<TreeJson>
  }

  async flat(project: string): Promise<ReadonlyArray<TaskJson>> {
    const out: Array<TaskJson> = []
    const walk = (ns: ReadonlyArray<TreeJson>) => ns.forEach((n) => (out.push(n.task), walk(n.children)))
    walk(await this.tree(project))
    return out
  }

  async waitState(id: string, state: string, ms = 60_000) {
    await until(async () => (await this.thread(id)).task.state === state, ms, `#${id} to be ${state}`)
  }

  events(): ReadonlyArray<Event> {
    const p = join(this.out, "events.jsonl")
    if (!existsSync(p)) return []
    return readFileSync(p, "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Event)
  }

  starts(task?: string) {
    return this.events().filter((e) => e.what === "start" && (task === undefined || e.task === task))
  }

  prompts(): ReadonlyArray<{ file: string; text: string }> {
    return readdirSync(this.out).filter((f) => f.endsWith(".prompt")).map((f) => ({
      file: f,
      text: readFileSync(join(this.out, f), "utf8"),
    }))
  }

  /** Every file under the temp dir except the settings file, as text. */
  allFiles(): ReadonlyArray<{ path: string; text: string }> {
    const files: Array<{ path: string; text: string }> = []
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f)
        const s = statSync(p)
        if (s.isDirectory()) walk(p)
        else if (!p.endsWith(join("agent-board", "config.toml")) && s.size < 5_000_000 && !p.endsWith("agent-board-bin")) {
          files.push({ path: p, text: readFileSync(p, "utf8") })
        }
      }
    }
    walk(this.dir)
    return files
  }

  /** Where any token value appears: in outputs, any file, or a thread. */
  async tokenLeaks(threadIds: ReadonlyArray<string> = []): Promise<ReadonlyArray<string>> {
    const tokens = [["board", this.settings().token]] as const
    const texts: Array<{ where: string; text: string }> = this.outputs.map((t, i) => ({ where: `output ${i}`, text: t }))
    for (const f of this.allFiles()) texts.push({ where: f.path, text: f.text })
    for (const id of threadIds) texts.push({ where: `thread ${id}`, text: JSON.stringify(await this.thread(id)) })
    const leaks: Array<string> = []
    for (const { where, text } of texts) {
      for (const [role, token] of tokens) if (text.includes(token)) leaks.push(`${role} token in ${where}`)
    }
    return leaks
  }

  async close() {
    for (const r of [...this.runners]) await this.stopRunner(r, "SIGKILL")
    // Kill any stand-in still alive (hang, slow), by its recorded pid.
    for (const e of this.events()) {
      try {
        process.kill(e.pid, "SIGKILL")
      } catch {}
    }
    this.board.close()
  }
}

export const startLines = (t: ThreadJson) => t.messages.filter((m) => m.text.startsWith("started · "))
export const childOf = (tasks: ReadonlyArray<TaskJson>, parent: string) =>
  tasks.filter((t) => t.parent._tag === "Some" && t.parent.value === parent)

/** The environment a session of `role` would get, for running a verb as that role. */
export const sessionOf = (w: World, role: string, project?: string, task?: string): Record<string, string> => ({
  AGENT_BOARD_ROLE: role,
  AGENT_BOARD_MACHINE: w.settings().machine,
  ...(project ? { AGENT_BOARD_PROJECT: project } : {}),
  ...(task ? { AGENT_BOARD_TASK: task } : {}),
})

/**
 * Move this process's clock (and so the in-process board's) forward, to let a lease lapse without
 * waiting. Returns the undo.
 */
export const shiftClock = (ms: number): (() => void) => {
  const real = Date.now
  const at = real()
  Date.now = () => real() + ms
  void at
  return () => {
    Date.now = real
  }
}
