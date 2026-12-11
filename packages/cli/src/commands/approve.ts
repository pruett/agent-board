/**
 * The one human gate (docs/design/phases.md, "The one human gate"): `release show <project>` prints
 * the release request the board makes from the project's PRD; `approve <project> [--agent T2=<agent>]`
 * approves it, owner only, and starts one build task per row of its Tasks. Both read `[routes]` and
 * the pipeline's order from this machine's config; in remote mode (an owner token), the gateway's
 * `release_show` and `approve` verbs do, with the gateway machine's.
 */
import { Console, Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { type AgentOverride, Approval, type ReleasePlan } from "@agent-board/protocol"
import { releaseShown } from "@agent-board/gateway/verbs"
import { loadMachineAgents } from "../agentsConfig.ts"
import { docRefused } from "./prd.ts"
import { Refused, refused, Usage } from "../errors.ts"
import { json, printJson } from "../io.ts"
import { callGateway, remoteOr } from "../remote.ts"
import { asCaller } from "../who.ts"

/** The routes and the pipeline's order, from this machine's config; a refusal naming what is missing. */
export const releasePlan = loadMachineAgents().pipe(
  Effect.flatMap((agents) =>
    agents.phases === undefined
      ? Effect.fail(new Refused({ message: agents.phasesError ?? "no phases loaded" }))
      : Effect.succeed<ReleasePlan>({ routes: agents.file.routes ?? {}, order: agents.phases.order })
  ),
)

const project = Argument.String("project").pipe(Argument.withDescription("The project"))

export const releaseShow = Command.make(
  "show",
  { project, json },
  Effect.fn(function*({ project, json }) {
    const shown = yield* remoteOr(
      (remote) => callGateway(remote, "release_show", { project }),
      Effect.gen(function*() {
        const plan = yield* releasePlan
        return releaseShown(yield* asCaller(() => Approval.use((a) => a.release(project, plan)).pipe(Effect.mapError(refused))))
      }),
    )
    const { text, ...parts } = shown
    yield* json ? printJson(parts) : Console.log(text)
  }),
).pipe(Command.withDescription("The release request for a project, made by the board from its PRD: the goal, open decisions with defaults, and who builds, verifies and reviews each task"))

export const release = Command.make("release").pipe(
  Command.withDescription("The release request the owner approves"),
  Command.withSubcommands([releaseShow]),
)

/** `T2=grok-cloud` as an override. */
const parseOverride = (value: string): Effect.Effect<AgentOverride, Usage> => {
  const m = /^([^=\s]+)=(\S+)$/.exec(value.trim())
  return m === null
    ? Effect.fail(new Usage({ message: `--agent ${value}: give a task row and an agent, like --agent T2=grok-cloud` }))
    : Effect.succeed({ row: m[1]!, agent: m[2]! })
}

export const approve = Command.make(
  "approve",
  {
    project,
    agent: Flag.String("agent").pipe(
      Flag.withDescription("Change one task's agent before the build starts, as <row>=<agent> (T2=grok-cloud); the PRD's row is edited, a new version. Repeat for several"),
      Flag.atLeast(0),
    ),
    json,
  },
  Effect.fn(function*({ project, agent, json }) {
    const overrides = yield* Effect.forEach(agent, parseOverride)
    const done = yield* remoteOr(
      (remote) =>
        callGateway(remote, "approve", { project, ...(overrides.length === 0 ? {} : { agents: overrides.map((o) => `${o.row}=${o.agent}`) }) }).pipe(
          Effect.map((d) => ({ ...d, tasks: d.tasks.map((t) => ({ row: t.row, id: t.id, agent: t.agent ?? undefined })) })),
        ),
      Effect.gen(function*() {
        const plan = yield* releasePlan
        return yield* asCaller(() => Approval.use((a) => a.approve(project, plan, overrides)).pipe(Effect.mapError(docRefused)))
      }),
    )
    if (json) return yield* printJson(done)
    yield* Console.log(`approved ${project} at PRD v${done.version}`)
    for (const t of done.tasks) yield* Console.log(`build ${t.row} #${t.id} → ${t.agent ?? "open"}`)
    if (done.answered.length > 0) yield* Console.log(`answered the approval ask of ${done.answered.map((id) => `#${id}`).join(" ")}`)
  }),
).pipe(Command.withDescription("Owner only: approve a project's PRD; the board labels it approved and starts one build task per row of its Tasks (each verified, then reviewed)"))
