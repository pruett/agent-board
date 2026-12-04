/**
 * A scripted stand-in for a coding agent, for the end-to-end tests. The headless host starts it as
 * `<cmd> -p <prompt>`. It plays the role in BOARD_ROLE using only `agent-board` commands
 * (STANDIN_AB, a JSON array, is how to run agent-board).
 * What it does is driven by markers in the brief, which every level copies down:
 *
 *   [projects:a,b]  orchestrator assigns a lead in each project (default STANDIN_PROJECT or demo)
 *   [review]        lead assigns an implementer and a reviewer --after it
 *   [ask]           implementer asks; the lead answers
 *   [ask-up]        implementer asks; the lead passes it up; the orchestrator passes it to the owner
 *   [exit1]/[exit0] implementer's first session exits with that code without a verb
 *   [hang]          implementer never exits and never calls a verb
 *   [slow:N]        implementer sleeps N seconds, then done
 *   [slow1:N]       implementer's first session sleeps N seconds, then exits 1 without a verb
 *   [nowd]          lead does not set working_directory.<machine>
 *   [badwd]         lead sets working_directory.<machine> to a path that does not exist
 *
 * With [badwd] or [hang], a lead that hears its implementer's task failed gives up (done) instead
 * of answering "try again".
 *
 * Every start is appended to $STANDIN_OUT/events.jsonl and the prompt saved beside it.
 * STANDIN_WORKDIR is the checkout the lead saves as its working directory.
 */
import { appendFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const env = process.env
const role = env.AGENT_BOARD_ROLE ?? ""
const task = env.AGENT_BOARD_TASK ?? ""
const out = env.STANDIN_OUT!
const prompt = process.argv.at(-1) ?? ""
const AB: Array<string> = JSON.parse(env.STANDIN_AB!)

const event = (what: string, extra: Record<string, unknown> = {}) =>
  appendFileSync(
    join(out, "events.jsonl"),
    JSON.stringify({ at: Date.now(), role, task, pid: process.pid, cwd: process.cwd(), what, ...extra }) + "\n",
  )

writeFileSync(join(out, `${role}-${task}-${Date.now()}-${process.pid}.prompt`), prompt)
event("start", { project: env.AGENT_BOARD_PROJECT ?? null, envKeys: Object.keys(env).filter((k) => /^(AGENT_)?BOARD_/.test(k)).sort() })

const ab = (...args: Array<string>): string => {
  const proc = Bun.spawnSync([...AB, ...args], { env: process.env, stdout: "pipe", stderr: "pipe" })
  if (proc.exitCode !== 0) {
    event("refused", { args, stderr: proc.stderr.toString() })
    console.error(`agent: agent-board ${args[0]} failed: ${proc.stderr.toString()}`)
    process.exit(3)
  }
  event("ok", { verb: args[0] })
  return proc.stdout.toString()
}

interface Opt<A> { readonly _tag: "Some" | "None"; readonly value?: A }
interface TaskJson {
  readonly id: string
  readonly kind: string
  readonly for: string
  readonly state: string
  readonly brief: string
  readonly result: Opt<string>
  readonly parent: Opt<string>
  readonly project: Opt<string>
}
interface TreeJson { readonly task: TaskJson; readonly children: ReadonlyArray<TreeJson> }
interface ThreadJson { readonly task: TaskJson; readonly messages: ReadonlyArray<{ readonly text: string }> }

const threadOf = (id: string) => JSON.parse(ab("thread", id, "--json")) as ThreadJson
const me = threadOf(task)
// A question's (or failure's) brief is its own text; the markers are on the task it is about (its parent).
const brief = (me.task.kind === "ask" || me.task.kind === "failed") && me.task.parent._tag === "Some"
  ? `${me.task.brief} ${threadOf(me.task.parent.value!).task.brief}`
  : me.task.brief
const has = (m: string) => brief.includes(`[${m}`)
const num = (m: string) => Number(new RegExp(`\\[${m}:(\\d+)\\]`).exec(brief)?.[1] ?? "0")
const project = env.AGENT_BOARD_PROJECT ?? env.STANDIN_PROJECT ?? "demo"

const myChildren = (projects: ReadonlyArray<string>): ReadonlyArray<TaskJson> => {
  const flat: Array<TaskJson> = []
  const walk = (ns: ReadonlyArray<TreeJson>) => ns.forEach((n) => (flat.push(n.task), walk(n.children)))
  for (const p of projects) walk(JSON.parse(ab("tree", p, "--json")) as ReadonlyArray<TreeJson>)
  return flat.filter((t) => t.kind === "assign" && t.parent._tag === "Some" && t.parent.value === task)
}
const results = (cs: ReadonlyArray<TaskJson>) => cs.map((c) => c.result.value ?? "").join("; ")

/** The answer to a question this task raised upward: the thread shows the question it waits on, with its answer. */
const answerFromAbove = (): string | undefined => {
  const i = me.messages.findLastIndex((m) => /^ask #\d+ → /.test(m.text))
  const a = me.messages.slice(i + 1).findLast((m) => m.text.startsWith("answer: "))
  return a?.text.slice("answer: ".length)
}
const askedAlready = () => me.messages.some((m) => /^ask #\d+ → /.test(m.text))
const answered = () => me.messages.find((m) => m.text.startsWith("answer: "))?.text
const failedBefore = () => me.messages.some((m) => m.text.startsWith("failed: "))

/** For a question task I hold: pass it up once, then relay the answer down. */
const relayUp = (passUp: boolean, own: string) => {
  if (!passUp) return ab("answer", task, own)
  if (!askedAlready()) return ab("ask", `passing up: ${brief.slice(0, 200)}`)
  const a = answerFromAbove()
  if (a === undefined) {
    event("no-answer-visible", { thread: me.messages.map((m) => m.text) })
    process.exit(4)
  }
  return ab("answer", task, a)
}

const projectsMarker = /\[projects:([a-z0-9,-]+)\]/.exec(brief)?.[1]?.split(",")

switch (role) {
  case "orchestrator": {
    if (me.task.kind === "request") {
      const ps = projectsMarker ?? [project]
      const children = myChildren(ps)
      if (children.length === 0) {
        ab("triage", JSON.stringify({ intent: "work", summary: "stand-in work", projects: ps }))
        for (const p of ps) ab("assign", "lead", brief, "--project", p)
        ab("wait")
      } else ab("done", `orchestrator: ${results(children)}`)
    } else if (me.task.kind === "ask") relayUp(true, "")
    else ab("answer", task, "orchestrator: try again")
    break
  }
  case "lead": {
    if (me.task.kind === "ask") {
      relayUp(has("ask-up"), "3 times, 2 s apart")
      break
    }
    if (me.task.kind === "failed") {
      if (has("badwd") || has("hang")) ab("done", "lead: the implementer's task failed; giving up")
      else ab("answer", task, "try again")
      break
    }
    const children = myChildren([project])
    if (children.length === 0) {
      if (has("badwd")) ab("setting", "set", `working_directory.${env.AGENT_BOARD_MACHINE}`, join(out, "does-not-exist"))
      else if (!has("nowd") && env.STANDIN_WORKDIR) ab("setting", "set", `working_directory.${env.AGENT_BOARD_MACHINE}`, env.STANDIN_WORKDIR)
      const impl = JSON.parse(ab("assign", "implementer", brief, "--json")) as { id: string }
      if (has("review")) ab("assign", "reviewer", `review #${impl.id}: ${brief}`, "--after", impl.id)
      ab("wait")
    } else ab("done", `lead: ${results(children)}`)
    break
  }
  case "implementer": {
    if (has("hang")) {
      event("hanging")
      await new Promise(() => {})
    }
    if (has("slow:")) await Bun.sleep(num("slow") * 1000)
    if ((has("ask") || has("ask-up")) && answered() === undefined) {
      ab("ask", "retry 3 times, or until the 60 s timeout? rec: 3 times")
      break
    }
    if (has("slow1:") && !failedBefore()) {
      await Bun.sleep(num("slow1") * 1000)
      event("exit-without-verb", { code: 1 })
      process.exit(1)
    }
    if ((has("exit1") || has("exit0")) && !failedBefore()) {
      const code = has("exit1") ? 1 : 0
      event("exit-without-verb", { code })
      process.exit(code)
    }
    ab("done", `implementer: ok${answered() ? ` (${answered()})` : ""} cwd ${process.cwd()}`)
    break
  }
  default:
    ab("done", `${role}: ok`)
}
event("end")
