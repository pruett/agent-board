/**
 * The one human gate (docs/design/phases.md, "The one human gate"): `release show <project>` prints
 * the release request the board makes from the project's PRD; `approve <project> [--agent T2=<agent>]`
 * approves it, owner only, and starts one build task per row of its Tasks. Both read `[routes]` and
 * the pipeline's order from this machine's config.
 */
import { Console, Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { type AgentOverride, Approval, type ReleasePlan, releaseText, type ReleaseRequest } from "@agent-board/protocol"
import { loadMachineAgents } from "../agentsConfig.ts"
import { docRefused } from "./prd.ts"
import { refused, Usage } from "../errors.ts"
import { json, printJson } from "../io.ts"
import { asCaller } from "../who.ts"

/** The shipped order, when the phases could not be read. */
const defaultOrder = ["intake", "build", "verify", "review", "ship", "learn"]

/** The routes and the pipeline's order, from this machine's config. */
export const releasePlan = loadMachineAgents().pipe(
  Effect.map((agents): ReleasePlan => ({ routes: agents.file.routes ?? {}, order: agents.phases?.order ?? defaultOrder })),
)

const project = Argument.String("project").pipe(Argument.withDescription("The project"))

const releaseJson = (r: ReleaseRequest) => ({
  project: r.project,
  version: r.version,
  goal: r.goal ?? null,
  decisions: r.decisions,
  phases: r.phases,
  swarm: r.swarm.map(({ row, agents }) => ({
    task: row.id,
    what: row.what,
    files: row.files,
    after: row.after,
    ...(row.area === undefined ? {} : { area: row.area }),
    agents: Object.fromEntries(Object.entries(agents).map(([phase, agent]) => [phase, agent ?? null])),
  })),
  problems: r.problems,
})

export const releaseShow = Command.make(
  "show",
  { project, json },
  Effect.fn(function*({ project, json }) {
    const plan = yield* releasePlan
    const request = yield* asCaller(() => Approval.use((a) => a.release(project, plan)).pipe(Effect.mapError(refused)))
    yield* json ? printJson(releaseJson(request)) : Console.log(releaseText(request))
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
    const plan = yield* releasePlan
    const done = yield* asCaller(() => Approval.use((a) => a.approve(project, plan, overrides)).pipe(Effect.mapError(docRefused)))
    if (json) return yield* printJson(done)
    yield* Console.log(`approved ${project} at PRD v${done.version}`)
    for (const t of done.tasks) yield* Console.log(`build ${t.row} #${t.id} → ${t.agent ?? "open"}`)
    if (done.answered.length > 0) yield* Console.log(`answered the approval ask of ${done.answered.map((id) => `#${id}`).join(" ")}`)
  }),
).pipe(Command.withDescription("Owner only: approve a project's PRD; the board labels it approved and starts one build task per row of its Tasks (each verified, then reviewed)"))
