/** Shared CLI flags, text resolution (inline / --file / stdin `-`), and human output formatters. */
import { readFileSync } from "node:fs"
import { Console, Effect, Option } from "effect"
import { Argument, Flag } from "effect/cli"
import type { ProjectReport, Task, Thread } from "@agent-board/protocol"
import { Refused, Usage } from "./errors.ts"

export const jsonFlag = Flag.Boolean("json").pipe(Flag.withDescription("Print JSON"), Flag.withDefault(false))
export const fileFlag = Flag.String("file").pipe(Flag.withDescription("Read text from file (or - for stdin)"), Flag.optional)
export const projectFlag = Flag.String("project").pipe(Flag.withDescription("Project name"), Flag.optional)
export const taskFlag = Flag.String("task").pipe(Flag.withDescription("Task ID"), Flag.optional)
export const textArg = Argument.String("text").pipe(Argument.withDescription("Text (or - for stdin)"), Argument.optional)

export const resolveText = Effect.fnUntraced(function*(
  arg: Option.Option<string>,
  file: Option.Option<string>,
  label = "text",
): Effect.fn.Return<string, Usage | Refused> {
  const readStdin = () =>
    Effect.tryPromise({
      try: () => Bun.stdin.text(),
      catch: (e) => new Refused({ message: `could not read stdin: ${e instanceof Error ? e.message : String(e)}` }),
    })
  if (Option.isSome(file)) {
    if (Option.isSome(arg)) return yield* new Usage({ message: `pass ${label} or --file, not both` })
    const text = file.value === "-"
      ? yield* readStdin()
      : yield* Effect.try({
          try: () => readFileSync(file.value, "utf8"),
          catch: (e) => new Refused({ message: `could not read ${file.value}: ${e instanceof Error ? e.message : String(e)}` }),
        })
    if (!text.trim()) return yield* new Usage({ message: `${label} is empty` })
    return text
  }
  if (Option.isNone(arg)) return yield* new Usage({ message: `missing ${label} (pass it as an argument or --file)` })
  const text = arg.value === "-" ? yield* readStdin() : arg.value
  if (!text.trim()) return yield* new Usage({ message: `${label} is empty` })
  return text
})

export const printJson = (value: unknown) => Console.log(JSON.stringify(value, null, 2))
export const firstLine = (s: string): string => s.split("\n")[0]!.trim()

export const taskLine = (t: Task): string => {
  const tags = [
    t.project,
    t.phase,
    t.row,
    t.agent ? `@${t.agent}` : undefined,
    t.awaitingApproval ? "awaiting approval" : undefined,
  ].filter(Boolean).join(" · ")
  return `#${t.id} [${t.state}]${tags ? ` (${tags})` : ""} ${firstLine(t.text)}`
}

export const formatThread = (th: Thread): string => {
  const lines = [
    taskLine(th.task),
    `from: ${th.task.from} -> ${th.task.for} in ${th.task.channel}`,
    ...(th.task.pr ? [`pr: ${th.task.pr}${th.task.head ? ` (${th.task.head})` : ""}`] : []),
    ...(th.task.branch ? [`branch: ${th.task.branch}${th.task.base ? ` (base ${th.task.base})` : ""}`] : []),
    ...(th.task.result ? [`result: ${th.task.result}`] : []),
    "",
    th.task.text,
  ]
  if (th.returned) lines.push("", "## Returned findings", th.returned)
  if (th.proof) lines.push("", "## Verify proof", th.proof)
  if (th.messages.length > 0) {
    lines.push("", "## Messages")
    for (const m of th.messages) lines.push(`[${m.at}] ${m.from}: ${m.text}`)
  }
  return lines.join("\n")
}

export const formatReport = (r: ProjectReport): string => {
  const lines = [`Report: ${r.project}`]
  if (r.rows.length === 0) {
    lines.push("  (no build rows yet)")
  } else {
    for (const row of r.rows) {
      const extra = [row.agent, row.pr, row.failures ? `failures:${row.failures}` : undefined, row.returns ? `returns:${row.returns}` : undefined]
        .filter(Boolean)
        .join("  ")
      lines.push(`  ${row.row}  #${row.task}  ${row.phase} [${row.state}]${extra ? `  ${extra}` : ""}`)
    }
  }
  if (r.closing.length > 0) {
    lines.push("", "Closing:")
    for (const c of r.closing) lines.push(`  #${c.task}  ${c.phase} [${c.state}]`)
  }
  if (r.misses.length > 0) {
    lines.push("", "Misses:")
    for (const m of r.misses) lines.push(`  - ${m}`)
  }
  return lines.join("\n")
}
