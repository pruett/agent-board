/**
 * A scripted stand-in for a coding agent, for the end-to-end tests. The headless host starts it as
 * `<this> -p <prompt>`; it saves the prompt it was given, reads `BOARD_ROLE`, and plays that role
 * using only `agent-board` commands:
 *
 * - orchestrator: assign the lead in STANDIN_PROJECT and wait; woken again, done with the lead's result.
 * - lead: answer a question; else save working_directory.<machine>, assign the implementer and
 *   wait; woken again, done with the implementer's result.
 * - implementer: with STANDIN_SCENARIO=ask, ask first; once answered (or without it), done.
 *
 * STANDIN_OUT is where prompts are saved, STANDIN_WORKDIR the lead's working directory, STANDIN_MAIN
 * the CLI's entry point.
 */
import { writeFileSync } from "node:fs"
import { join } from "node:path"

const env = process.env
const role = env.BOARD_ROLE ?? ""
const task = env.BOARD_TASK ?? ""
const project = env.STANDIN_PROJECT ?? "demo"
const prompt = process.argv.at(-1) ?? ""

writeFileSync(join(env.STANDIN_OUT!, `${role}-${task}-${Date.now()}-${process.pid}.prompt`), prompt)

/** Run one agent-board command; stop the session on a refusal, as an agent would give up. */
const ab = (...args: Array<string>): string => {
  const proc = Bun.spawnSync([process.execPath, "--no-env-file", env.STANDIN_MAIN!, ...args], {
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const out = proc.stdout.toString()
  if (proc.exitCode !== 0) {
    console.error(`stand-in ${role}: agent-board ${args[0]} failed: ${proc.stderr.toString()}`)
    process.exit(1)
  }
  console.log(`stand-in ${role}: agent-board ${args[0]} ok`)
  return out
}

interface TaskJson {
  readonly id: string
  readonly kind: string
  readonly state: string
  readonly result: { readonly _tag: "Some"; readonly value: string } | { readonly _tag: "None" }
  readonly parent: { readonly _tag: "Some"; readonly value: string } | { readonly _tag: "None" }
}
interface TreeJson {
  readonly task: TaskJson
  readonly children: ReadonlyArray<TreeJson>
}

const thread = JSON.parse(ab("thread", task, "--json")) as {
  task: TaskJson
  messages: ReadonlyArray<{ text: string }>
}

/** The assignments made from my task, from the project's tree. */
const myChildren = (): ReadonlyArray<TaskJson> => {
  const flat: Array<TaskJson> = []
  const walk = (nodes: ReadonlyArray<TreeJson>) => nodes.forEach((n) => (flat.push(n.task), walk(n.children)))
  walk(JSON.parse(ab("tree", project, "--json")) as ReadonlyArray<TreeJson>)
  return flat.filter((t) => t.kind === "assign" && t.parent._tag === "Some" && t.parent.value === task)
}

const results = (children: ReadonlyArray<TaskJson>) =>
  children.map((c) => (c.result._tag === "Some" ? c.result.value : "")).join("; ")

switch (role) {
  case "orchestrator": {
    const children = myChildren()
    if (children.length === 0) {
      ab("assign", "lead", `${thread.task.kind === "request" ? "From the owner: " : ""}add retry to the export job`, "--project", project)
      ab("wait")
    } else {
      ab("done", `orchestrator: ${results(children)}`)
    }
    break
  }
  case "lead": {
    if (thread.task.kind === "ask") {
      ab("answer", task, "3 times, 2 s apart")
      break
    }
    const children = myChildren()
    if (children.length === 0) {
      ab("setting", "set", `working_directory.${env.BOARD_MACHINE}`, env.STANDIN_WORKDIR!)
      ab("assign", "implementer", "add retry; done when a failed upload is retried")
      ab("wait")
    } else {
      ab("done", `lead: ${results(children)}`)
    }
    break
  }
  case "implementer": {
    const answer = thread.messages.find((m) => m.text.startsWith("answer: "))
    if (env.STANDIN_SCENARIO === "ask" && answer === undefined) {
      ab("ask", "retry 3 times, or until the 60 s timeout? rec: 3 times")
    } else {
      ab("done", `implementer: retry added${answer ? ` (${answer.text})` : ""}, cwd ${process.cwd()}`)
    }
    break
  }
  default:
    console.error(`stand-in: no script for role ${role}`)
    process.exit(1)
}
