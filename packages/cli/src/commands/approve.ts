/**
 * The one human gate (docs/design/phases.md, "The one human gate"), at the end of the plan phase:
 * `plan list` lists the plans waiting on the owner; `plan show <project>` prints the plan summary the
 * board makes from the project's PRD; `plan approve <project> [--agent T2=<agent>]` (or `approve`)
 * approves it, owner only, and starts one build task per row of its Tasks. `plan start <project>
 * [--request <id>]` (the orchestrator, or the plan agent) starts a PRD whose `Gate:` line is `none` the
 * same way, without approval, and tells the owner how to stop it. `--request <id>` names
 * one request's own PRD in the project, approved on its own; without it, the project's PRD. show and
 * approve read `[routes]` and the pipeline's order from this machine's config; in remote mode (an owner token),
 * the gateway's `plan_list`, `plan_show`, `plan_approve` and `plan_start` verbs do, with the gateway machine's.
 */
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { type AgentOverride, Approval, type PlanRoutes, TaskId } from "@agent-board/protocol"
import { planShown } from "@agent-board/gateway/verbs"
import { loadMachineAgents } from "../agentsConfig.ts"
import { docRefused, requestFlag } from "./prd.ts"
import { Refused, refused, Usage } from "../errors.ts"
import { json, printJson } from "../io.ts"
import { callGateway, remoteOr } from "../remote.ts"
import { asCaller } from "../who.ts"

/** The routes and the pipeline's order, from this machine's config; a refusal naming what is missing. */
export const planRoutes = loadMachineAgents().pipe(
  Effect.flatMap((agents) =>
    agents.phases === undefined
      ? Effect.fail(new Refused({ message: agents.phasesError ?? "no phases loaded" }))
      : Effect.succeed<PlanRoutes>({ routes: agents.file.routes ?? {}, order: agents.phases.order })
  ),
)

const project = Argument.String("project").pipe(Argument.withDescription("The project"))

/** `--request` as the protocol's argument, and as a gateway verb's input. */
const requestOf = (request: Option.Option<string>) => Option.getOrUndefined(Option.map(request, TaskId.make))
const requestIn = (request: Option.Option<string>) => (Option.isSome(request) ? { request: TaskId.make(request.value) } : {})

export const planShow = Command.make(
  "show",
  { project, request: requestFlag, json },
  Effect.fn(function*({ project, request, json }) {
    const shown = yield* remoteOr(
      (remote) => callGateway(remote, "plan_show", { project, ...requestIn(request) }),
      Effect.gen(function*() {
        const plan = yield* planRoutes
        return planShown(yield* asCaller(() => Approval.use((a) => a.summary(project, plan, requestOf(request))).pipe(Effect.mapError(refused))))
      }),
    )
    const { text, ...parts } = shown
    yield* json ? printJson(parts) : Console.log(text)
  }),
).pipe(Command.withDescription("A project's plan, as the owner approves it: the board makes it from the PRD (the goal, open decisions with defaults, and who builds, verifies and reviews each task); prd show has the whole PRD"))

export const planList = Command.make(
  "list",
  { json },
  Effect.fn(function*({ json }) {
    const waiting = yield* remoteOr(
      (remote) => callGateway(remote, "plan_list", {}),
      asCaller(() => Approval.use((a) => a.pending()).pipe(Effect.mapError(refused))).pipe(
        Effect.map((all) =>
          all.map((p) => ({
            project: p.project,
            ask: p.ask as string,
            thread: p.thread as string,
            ...(p.request === undefined ? {} : { request: p.request as string }),
          }))
        ),
      ),
    )
    if (json) return yield* printJson(waiting)
    if (waiting.length === 0) return yield* Console.log("no plans wait for your approval")
    for (const w of waiting) {
      const of = w.request === undefined ? w.project : `${w.project} --request ${w.request}`
      yield* Console.log(`${of}  asked in #${w.ask}: agent-board plan show ${of}; agent-board plan approve ${of}`)
    }
  }),
).pipe(Command.withDescription("Owner only: the plans waiting for your approval, oldest first"))

/** `T2=grok-cloud` as an override. */
const parseOverride = (value: string): Effect.Effect<AgentOverride, Usage> => {
  const m = /^([^=\s]+)=(\S+)$/.exec(value.trim())
  return m === null
    ? Effect.fail(new Usage({ message: `--agent ${value}: give a task row and an agent, like --agent T2=grok-cloud` }))
    : Effect.succeed({ row: m[1]!, agent: m[2]! })
}

const approveCommand = () => Command.make(
  "approve",
  {
    project,
    agent: Flag.String("agent").pipe(
      Flag.withDescription("Change one task's agent before the build starts, as <row>=<agent> (T2=grok-cloud); the PRD's row is edited, a new version. Repeat for several"),
      Flag.atLeast(0),
    ),
    request: requestFlag,
    json,
  },
  Effect.fn(function*({ project, agent, request, json }) {
    const overrides = yield* Effect.forEach(agent, parseOverride)
    const done = yield* remoteOr(
      (remote) =>
        callGateway(remote, "plan_approve", { project, ...requestIn(request), ...(overrides.length === 0 ? {} : { agents: overrides.map((o) => `${o.row}=${o.agent}`) }) }).pipe(
          Effect.map((d) => ({ ...d, tasks: d.tasks.map((t) => ({ row: t.row, id: t.id, agent: t.agent ?? undefined })) })),
        ),
      Effect.gen(function*() {
        const plan = yield* planRoutes
        return yield* asCaller(() => Approval.use((a) => a.approve(project, plan, overrides, requestOf(request))).pipe(Effect.mapError(docRefused)))
      }),
    )
    if (json) return yield* printJson(done)
    yield* Console.log(`approved ${Option.isSome(request) ? `request #${request.value} in ${project}` : project} at PRD v${done.version}`)
    for (const t of done.tasks) yield* Console.log(`build ${t.row} #${t.id} → ${t.agent ?? "open"}`)
    if (done.answered.length > 0) yield* Console.log(`answered the approval ask of ${done.answered.map((id) => `#${id}`).join(" ")}`)
  }),
).pipe(Command.withDescription("Owner only: approve a project's plan; the board labels it approved and starts one build task per row of its Tasks (each verified, then reviewed)"))

export const planStart = Command.make(
  "start",
  { project, request: requestFlag, json },
  Effect.fn(function*({ project, request, json }) {
    const done = yield* remoteOr(
      (remote) =>
        callGateway(remote, "plan_start", { project, ...requestIn(request) }).pipe(
          Effect.map((d) => ({ ...d, tasks: d.tasks.map((t) => ({ row: t.row, id: t.id, agent: t.agent ?? undefined })) })),
        ),
      Effect.gen(function*() {
        const plan = yield* planRoutes
        return yield* asCaller(() => Approval.use((a) => a.start(project, plan, requestOf(request))).pipe(Effect.mapError(refused)))
      }),
    )
    if (json) return yield* printJson(done)
    const what = Option.isSome(request) ? `request #${request.value} in ${project}` : project
    yield* Console.log(`started ${what} at PRD v${done.version}, without approval (Gate: none)`)
    for (const t of done.tasks) yield* Console.log(`build ${t.row} #${t.id} → ${t.agent ?? "open"}; stop it with agent-board cancel ${t.id}`)
    yield* Console.log(`told the owner (#${done.notice})`)
  }),
).pipe(Command.withDescription("Orchestrator (the plan) or owner: start a PRD's build without approval when its Gate: line is none, as approve does; the owner is told how to stop it. A Gate naming deploy, secrets, spending, delete-remote or prod-write, or no Gate line, is refused: ask the owner (ask --approval)"))

/** `approve <project>`: the same as `plan approve <project>`. */
export const approve = approveCommand()

export const planCommand = Command.make("plan").pipe(
  Command.withDescription("The plan the owner approves, at the end of the plan phase: list the ones waiting, show one, approve it; or start one whose Gate is none without approval"),
  Command.withSubcommands([planList, planShow, approveCommand(), planStart]),
)
