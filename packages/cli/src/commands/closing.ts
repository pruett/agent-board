/**
 * Closing a project (docs/design/phases.md, "Review: per PR, then the project"):
 *
 * - `project review <name>`: the owner or the orchestrator (the close intent) hands the project to
 *   its review, the one project-level review task that asks the owner once to merge every PR. The board
 *   also starts it by itself once every row's review is done; either way there is one.
 * - `report --project <name>`: read only. Per Tasks row: its latest phase task and state, its PR and
 *   head, its worktree (present on this machine or not), failures, time-outs and send-backs; then the
 *   project-level tasks and every miss. The project's review posts it as the closing report. With
 *   `--request <id>`, only that request's tasks and misses: the report its closing review posts.
 */
import { existsSync } from "node:fs"
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Approval, Read } from "@agent-board/protocol"
import { refused } from "../errors.ts"
import { json, printJson } from "../io.ts"
import { asCaller } from "../who.ts"

export const projectReview = Command.make(
  "review",
  { project: Argument.String("name").pipe(Argument.withDescription("The project to hand to its review")), json },
  Effect.fn(function*({ project, json }) {
    const id = yield* asCaller(() => Approval.use((a) => a.reviewProject(project)).pipe(Effect.mapError(refused)))
    if (json) return yield* printJson({ project, review: id })
    yield* Console.log(`review of ${project}: #${id} (asks the owner once to merge every PR, then closes the project)`)
  }),
).pipe(Command.withDescription("Owner or orchestrator: hand a project to its review, which asks the owner once to merge every PR and closes the project"))

/** A table as aligned text columns. */
const table = (head: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<string> => {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)))
  const line = (cells: ReadonlyArray<string>) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd()
  return [line(head), ...rows.map(line)]
}

export const report = Command.make(
  "report",
  {
    project: Flag.String("project").pipe(Flag.withDescription("The project to report on")),
    request: Flag.String("request").pipe(
      Flag.withDescription("A request's task id: only that request's tasks (its closing review's report), not the whole project"),
      Flag.optional,
    ),
    json,
  },
  Effect.fn(function*({ project, request, json }) {
    const scoped = Option.getOrUndefined(request)
    const found = yield* asCaller(() => Read.use((r) => r.report(project, scoped)).pipe(Effect.mapError(refused)))
    const worktree = (path: string | undefined) => (path === undefined ? "none" : existsSync(path) ? `present ${path}` : "removed")
    if (json) {
      return yield* printJson({
        ...found,
        rows: found.rows.map((r) => ({ ...r, worktree: worktree(r.workspace).split(" ")[0] })),
      })
    }
    const rows = table(
      ["task", "phase", "state", "PR", "head", "worktree", "failures", "timed out", "sent back"],
      found.rows.map((r) => [
        `${r.row} #${r.task}`,
        r.phase,
        r.state,
        r.pr ?? "-",
        r.head?.slice(0, 12) ?? "-",
        worktree(r.workspace),
        String(r.failures),
        String(r.timedOut),
        String(r.returns),
      ]),
    )
    yield* Console.log(
      [
        `Report: ${scoped === undefined ? project : `request #${scoped} in ${project}`}`,
        "",
        ...(found.rows.length === 0 ? ["No approved tasks."] : rows),
        "",
        `Project: ${found.closing.length === 0 ? "no project-level task yet" : found.closing.map((c) => `${c.phase} #${c.task} ${c.state}`).join(" · ")}`,
        "",
        "Misses:",
        ...(found.misses.length === 0 ? ["- none"] : found.misses.map((m) => `- ${m}`)),
      ].join("\n"),
    )
  }),
).pipe(Command.withDescription("Read only: a project's tasks (state, PR, worktree, failures), its project-level tasks and its misses; --request: one request's"))
