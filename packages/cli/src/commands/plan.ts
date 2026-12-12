/** 5-phase planning, document, and project commands: prd, rules, plan, approve, project. */
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import {
  appendDoc,
  approvePlan,
  closeProject,
  listProjects,
  newProject,
  pendingApprovals,
  planSummary,
  readDoc,
  startPlan,
  startProjectReview,
  writeDoc,
} from "@agent-board/protocol"
import { loadCaller, loadConnection, loadRoutes } from "../config.ts"
import { type Refused, Usage } from "../errors.ts"
import { fileFlag, jsonFlag, printJson, projectFlag, resolveText, textArg } from "../io.ts"
import { runVerb } from "../remote.ts"

const versionFlag = Flag.Int("version").pipe(Flag.withDescription("Version you read (optimistic concurrency)"))
const reasonFlag = Flag.String("reason").pipe(Flag.withDescription("Why the document changed"))

const resolveProjectForDoc = Effect.fnUntraced(function*(
  flag: Option.Option<string>,
): Effect.fn.Return<string | undefined, Usage | Refused> {
  const conn = yield* loadConnection()
  const explicit = Option.getOrUndefined(flag)
  const p = explicit ?? (conn.mode === "direct" ? (yield* loadCaller()).project : undefined)
  if (conn.mode === "direct" && !p) {
    return yield* new Usage({ message: "missing project: pass --project <name> or set AGENT_BOARD_PROJECT" })
  }
  return p
})

const prdShow = Command.make("show", { project: projectFlag, json: jsonFlag }, Effect.fn(function*({ project, json }) {
  const p = yield* resolveProjectForDoc(project)
  const shown = yield* runVerb("prd_show", { ...(p ? { project: p } : {}) }, readDoc({ project: p! }))
  if (json) return yield* printJson(shown)
  if (shown.version === 0) return yield* Console.error("PRD v0 (empty)")
  yield* Console.error(`PRD v${shown.version}${shown.by ? ` (by ${shown.by})` : ""}`)
  yield* Console.log(shown.text)
})).pipe(Command.withDescription("Show a project's PRD"))

const prdUpdate = Command.make(
  "update",
  { text: textArg, file: fileFlag, project: projectFlag, version: versionFlag, reason: reasonFlag, json: jsonFlag },
  Effect.fn(function*({ text, file, project, version, reason, json }) {
    const body = yield* resolveText(text, file, "PRD text")
    const p = yield* resolveProjectForDoc(project)
    const changed = yield* runVerb("prd_update", { ...(p ? { project: p } : {}), text: body, version, reason }, writeDoc({ project: p! }, body, version, reason))
    if (json) return yield* printJson(changed)
    yield* Console.log(`PRD updated: v${changed.from} -> v${changed.version} (notified ${changed.notified} running task(s))`)
  }),
).pipe(Command.withDescription("Replace a project's PRD at expected version"))

const prdAppend = Command.make(
  "append",
  { section: Argument.String("section"), text: textArg, file: fileFlag, project: projectFlag, version: versionFlag, json: jsonFlag },
  Effect.fn(function*({ section, text, file, project, version, json }) {
    const body = yield* resolveText(text, file, "section text")
    const p = yield* resolveProjectForDoc(project)
    const changed = yield* runVerb("prd_append", { ...(p ? { project: p } : {}), section, text: body, version }, appendDoc({ project: p! }, section, body, version))
    if (json) return yield* printJson(changed)
    yield* Console.log(`PRD section "${section}" updated: v${changed.from} -> v${changed.version}`)
  }),
).pipe(Command.withDescription("Append text to a PRD section at expected version"))

export const prdCmd = Command.make("prd").pipe(
  Command.withDescription("Read and update a project's PRD"),
  Command.withSubcommands([prdShow, prdUpdate, prdAppend]),
)

const rulesShow = Command.make("show", { json: jsonFlag }, Effect.fn(function*({ json }) {
  const shown = yield* runVerb("rules_show", {}, readDoc("org"))
  if (json) return yield* printJson(shown)
  if (shown.version === 0) return yield* Console.error("Rules v0 (empty)")
  yield* Console.error(`Rules v${shown.version}${shown.by ? ` (by ${shown.by})` : ""}`)
  yield* Console.log(shown.text)
})).pipe(Command.withDescription("Show org rules doc"))

const rulesUpdate = Command.make(
  "update",
  { text: textArg, file: fileFlag, version: versionFlag, reason: reasonFlag, json: jsonFlag },
  Effect.fn(function*({ text, file, version, reason, json }) {
    const body = yield* resolveText(text, file, "rules text")
    const changed = yield* runVerb("rules_update", { text: body, version, reason }, writeDoc("org", body, version, reason))
    if (json) return yield* printJson(changed)
    yield* Console.log(`Rules updated: v${changed.from} -> v${changed.version} (notified ${changed.notified} running task(s))`)
  }),
).pipe(Command.withDescription("Rewrite org rules doc (owner only)"))

export const rulesCmd = Command.make("rules").pipe(
  Command.withDescription("Read and update the org rules doc"),
  Command.withSubcommands([rulesShow, rulesUpdate]),
)

const agentOverridesFlag = Flag.String("agent").pipe(
  Flag.withDescription("Override row agent as ROW=AGENT (repeatable)"),
  Flag.between(0, 64),
)

const parseOverrides = Effect.fnUntraced(function*(list: ReadonlyArray<string>): Effect.fn.Return<ReadonlyArray<{ readonly row: string; readonly agent: string }>, Usage> {
  return yield* Effect.forEach(list, (s) => {
    const eq = s.indexOf("=")
    return eq > 0 && eq < s.length - 1
      ? Effect.succeed({ row: s.slice(0, eq), agent: s.slice(eq + 1) })
      : Effect.fail(new Usage({ message: `bad --agent "${s}": expected ROW=AGENT` }))
  })
})

const planList = Command.make("list", { json: jsonFlag }, Effect.fn(function*({ json }) {
  const waiting = yield* runVerb("plan_list", {}, pendingApprovals())
  if (json) return yield* printJson(waiting)
  if (waiting.length === 0) return yield* Console.log("No plans awaiting approval.")
  for (const w of waiting) yield* Console.log(`${w.project}  (ask #${w.ask})`)
})).pipe(Command.withDescription("List projects awaiting owner approval"))

const planShow = Command.make("show", { project: Argument.String("project"), json: jsonFlag }, Effect.fn(function*({ project, json }) {
  const routes = yield* loadRoutes()
  const shown = yield* runVerb("plan_show", { project }, planSummary(project, routes))
  if (json) return yield* printJson(shown)
  yield* Console.log(shown.text)
})).pipe(Command.withDescription("Show plan summary, open decisions, and swarm table"))

const runApprove = Effect.fn(function*({ project, agents, json }: { project: string; agents: ReadonlyArray<string>; json: boolean }) {
  const overrides = yield* parseOverrides(agents)
  const routes = yield* loadRoutes()
  const approved = yield* runVerb(
    "plan_approve",
    { project, ...(agents.length > 0 ? { agents: [...agents] } : {}) },
    approvePlan(project, routes, overrides),
  )
  if (json) return yield* printJson(approved)
  yield* Console.log(`Approved ${approved.project} (PRD v${approved.version}): started ${approved.tasks.length} build task(s)`)
  for (const t of approved.tasks) yield* Console.log(`  ${t.row} -> #${t.id}${t.agent ? ` (@${t.agent})` : ""}`)
})

const planApprove = Command.make("approve", { project: Argument.String("project"), agents: agentOverridesFlag, json: jsonFlag }, runApprove)
  .pipe(Command.withDescription("Approve a project's PRD and start its build tasks (owner only)"))

export const approveCmd = Command.make("approve", { project: Argument.String("project"), agents: agentOverridesFlag, json: jsonFlag }, runApprove)
  .pipe(Command.withDescription("Approve a project's PRD and start its build tasks (alias for plan approve)"))

const planStart = Command.make("start", { project: Argument.String("project"), json: jsonFlag }, Effect.fn(function*({ project, json }) {
  const routes = yield* loadRoutes()
  const started = yield* runVerb("plan_start", { project }, startPlan(project, routes))
  if (json) return yield* printJson(started)
  yield* Console.log(`Started ${started.tasks.length} build task(s) for ${started.project} (PRD v${started.version})`)
  for (const t of started.tasks) yield* Console.log(`  ${t.row} -> #${t.id}${t.agent ? ` (@${t.agent})` : ""}`)
})).pipe(Command.withDescription("Start build rows for a Gate: none PRD"))

export const planCmd = Command.make("plan").pipe(
  Command.withDescription("Inspect, approve, and start PRD plans"),
  Command.withSubcommands([planList, planShow, planApprove, planStart]),
)

const projectList = Command.make("list", { json: jsonFlag }, Effect.fn(function*({ json }) {
  const list = yield* runVerb("project_list", {}, listProjects())
  if (json) return yield* printJson(list)
  if (list.length === 0) return yield* Console.log("No open projects.")
  for (const p of list) {
    yield* Console.log(`${p.name}${p.approved ? ` [approved v${p.approved}]` : ""}${p.goal ? ` — ${p.goal}` : ""}`)
  }
})).pipe(Command.withDescription("List open projects"))

const projectNew = Command.make(
  "new",
  { name: Argument.String("name"), repo: Flag.String("repo").pipe(Flag.withDescription("Git repository URL"), Flag.optional), json: jsonFlag },
  Effect.fn(function*({ name, repo, json }) {
    const r = Option.getOrUndefined(repo)
    const created = yield* runVerb("project_new", { project: name, ...(r ? { repo: r } : {}) }, newProject(name, r))
    if (json) return yield* printJson(created)
    yield* Console.log(`Project ${created.name} ready${created.repo ? ` (${created.repo})` : ""}`)
  }),
).pipe(Command.withDescription("Create or reopen a project and its channels"))

const projectReview = Command.make("review", { name: Argument.String("name"), json: jsonFlag }, Effect.fn(function*({ name, json }) {
  const res = yield* runVerb("project_review", { project: name }, startProjectReview(name, false).pipe(Effect.map((t) => ({ task: t ?? null }))))
  if (json) return yield* printJson(res)
  yield* Console.log(res.task ? `Project review task #${res.task} ready for ${name}` : `No review task created for ${name}`)
})).pipe(Command.withDescription("Start the project's closing review task"))

const projectClose = Command.make(
  "close",
  { name: Argument.String("name"), reason: textArg, file: fileFlag, json: jsonFlag },
  Effect.fn(function*({ name, reason, file, json }) {
    const why = yield* resolveText(reason, file, "reason")
    const res = yield* runVerb("project_close", { project: name, reason: why }, closeProject(name, why))
    if (json) return yield* printJson(res)
    yield* Console.log(`Closed ${res.project} (canceled ${res.canceled} open task(s))`)
  }),
).pipe(Command.withDescription("Cancel open tasks and close a project"))

export const projectCmd = Command.make("project").pipe(
  Command.withDescription("Manage projects"),
  Command.withSubcommands([projectList, projectNew, projectReview, projectClose]),
)

export const planCommands = [prdCmd, rulesCmd, planCmd, approveCmd, projectCmd] as const
