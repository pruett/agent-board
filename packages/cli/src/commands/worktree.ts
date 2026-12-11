/**
 * `worktree remove <task>`: the project's review removes a build task's worktree after its PR merged
 * (docs/design/phases.md, "Code, not prompts"). Wraps the runner's `removeWorktree`, so it removes
 * only that task's worktree, never the main checkout, and keeps the branch.
 */
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Entries, Read, TaskId } from "@agent-board/protocol"
import { removeWorktree, workingDirectory, worktreePath } from "@agent-board/runner"
import { Refused, refused } from "../errors.ts"
import { json, printJson } from "../io.ts"
import { expandHome, readSettings } from "../settings.ts"
import { asCaller } from "../who.ts"

/** The project's checkout on this machine, as the runner finds it: `working_directory.<machine>`, else `<root>/<project>`. */
const checkoutOf = (id: TaskId) =>
  Effect.gen(function*() {
    const settings = yield* readSettings()
    return yield* asCaller(() =>
      Effect.gen(function*() {
        const thread = yield* Read.use((r) => r.thread(id))
        const resolved = yield* Entries.use((e) =>
          e.resolve({ project: thread.task.project, role: thread.task.for, machine: settings.machine })
        )
        // Any phase task of a row names the build task whose worktree it works in: `ab.workspace` ends `ab-<id>`.
        const owner = /(?:^|\/)ab-([^\/]+)$/.exec(thread.workspace ?? "")?.[1]
        return { path: workingDirectory(thread.task, resolved, settings.defaultRoot).path, task: owner === undefined ? id : TaskId.make(owner) }
      }).pipe(Effect.mapError(refused))
    )
  })

export const remove = Command.make(
  "remove",
  {
    task: Argument.String("task").pipe(Argument.withDescription("A phase task of the row (its build task, or the verify or review after it) whose worktree to remove"), Argument.withSchema(TaskId)),
    checkout: Flag.String("checkout").pipe(
      Flag.withDescription("The project's main checkout; default the one the runner uses on this machine"),
      Flag.optional,
    ),
    json,
  },
  Effect.fn(function*({ task, checkout, json }) {
    const found = Option.isSome(checkout) ? { path: expandHome(checkout.value), task } : yield* checkoutOf(task)
    const main = found.path
    const removed = yield* removeWorktree(main, found.task).pipe(Effect.mapError((e) => new Refused({ message: e.reason })))
    const path = worktreePath(main, found.task)
    if (json) return yield* printJson({ task: found.task, path, removed })
    yield* Console.log(removed ? `removed ${path}` : `no worktree for task ${found.task} at ${path}`)
  }),
).pipe(Command.withDescription("Remove a build task's worktree after its PR merged; never the main checkout, and the branch stays"))

export const worktree = Command.make("worktree").pipe(
  Command.withDescription("A build task's git worktree, made by the runner before its session"),
  Command.withSubcommands([remove]),
)
