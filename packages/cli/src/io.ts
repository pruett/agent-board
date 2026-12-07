/** Shared pieces of every command: text in (inline, `--file`, or `-` for stdin), plain or JSON out. */
import { Console, Effect, FileSystem, Option, Schema } from "effect"
import { Argument, Flag } from "effect/cli"
import { type Task, Task as TaskSchema, type TaskTree } from "@agent-board/protocol"
import { Refused, Usage } from "./errors.ts"

/** `--json`: print data instead of sentences. */
export const json = Flag.Boolean("json").pipe(Flag.withDescription("Print JSON instead of plain text"), Flag.withDefault(false))

/** `--file <path>`: take the text from a file. */
export const file = Flag.String("file").pipe(
  Flag.withDescription("Read the text from this file"),
  Flag.optional,
)

/** A text argument that may be left out when `--file` gives it, or `-` for stdin. */
export const textArg = (name: string, description: string) =>
  Argument.String(name).pipe(Argument.withDescription(`${description}; - reads stdin`), Argument.optional)

/** The text from the argument, `--file`, or stdin; exactly one of them. */
export const resolveText = (
  name: string,
  inline: Option.Option<string>,
  path: Option.Option<string>,
): Effect.Effect<string, Usage | Refused, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    if (Option.isSome(inline) && Option.isSome(path)) {
      return yield* new Usage({ message: `give the ${name} as an argument or with --file, not both` })
    }
    if (Option.isSome(path)) {
      const fs = yield* FileSystem.FileSystem
      return yield* fs.readFileString(path.value).pipe(
        Effect.mapError(() => new Refused({ message: `could not read ${path.value}` })),
      )
    }
    if (Option.isNone(inline)) return yield* new Usage({ message: `missing ${name}: give it as an argument, with --file, or - for stdin` })
    if (inline.value === "-") {
      return yield* Effect.tryPromise({
        try: () => Bun.stdin.text(),
        catch: () => new Refused({ message: "could not read stdin" }),
      })
    }
    return inline.value
  }).pipe(
    Effect.flatMap((text) =>
      text.trim() === "" ? Effect.fail(new Usage({ message: `the ${name} is empty` })) : Effect.succeed(text)
    ),
  )

/** Print a value as JSON, one document. */
export const printJson = (value: unknown) => Console.log(JSON.stringify(value, null, 2))

const taskCodec = Schema.toCodecJson(TaskSchema)

/** A task as JSON, the protocol's own encoding. */
export const taskJson = (task: Task): unknown => Schema.encodeSync(taskCodec)(task)

/** A task tree as JSON: `{ task, children }` all the way down. */
export const treeJson = (tree: TaskTree): unknown => ({ task: taskJson(tree.task), children: tree.children.map(treeJson) })

/** The first line of a text, cut to `max` characters. */
export const firstLine = (text: string, max = 100): string => {
  const line = text.trim().split("\n")[0] ?? ""
  return line.length > max ? line.slice(0, max - 1) + "…" : line
}

/** One task on one line: `#12 assign lead→implementer [demo] ready: <brief>`. */
export const taskLine = (t: Task): string =>
  `#${t.id} ${t.kind} ${t.from}→${t.for}${Option.match(t.project, { onNone: () => "", onSome: (p) => ` [${p}]` })} ${t.state}: ${firstLine(t.brief)}`
