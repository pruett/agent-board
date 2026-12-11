/**
 * `skill show <name>`: a skill's full text (its SKILL.md), for an agent whose `skills` setting is
 * `cli` (docs/design/phases.md, "Access, push and pull"). Found in the session's phase first, then
 * the other phases, then the repo this runs in (skills.ts). Each fetch is logged with its task and
 * skill: locally a JSON line in `<state dir>/skills.log`; in remote mode the gateway's `get_skill`
 * logs it. `skill list` prints the index a prompt's `{{skills}}` gives.
 */
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { TaskId } from "@agent-board/protocol"
import { dirname, join } from "node:path"
import { loadMachineAgents } from "../agentsConfig.ts"
import { Refused } from "../errors.ts"
import { json, printJson } from "../io.ts"
import { callGateway, remoteMode } from "../remote.ts"
import { settingsPath, stateDir } from "../settings.ts"
import { findSkills, logSkillFetch, repoOf, type SkillPlaces } from "../skills.ts"

/** Where the skills log is: `<state dir>/skills.log`. */
export const skillLogPath = (env: Readonly<Record<string, string | undefined>> = process.env): string => join(stateDir(env), "skills.log")

/** Where a local fetch looks: this machine's phases (the role's own first) and the repo it runs in. */
const localPlaces = Effect.gen(function*() {
  const agents = yield* loadMachineAgents()
  const configDir = dirname(yield* settingsPath())
  const loaded = agents.phases
  const phases = loaded === undefined ? [] : [...loaded.order, ...Object.keys(loaded.phases).filter((p) => !loaded.order.includes(p))]
  const role = process.env.AGENT_BOARD_ROLE
  const phase = role === undefined || role === "" || role === "owner"
    ? undefined
    : agents.file.roles?.[role as "lead"]?.phase
  return { configDir, phases, phase, repo: repoOf(process.cwd()) } satisfies SkillPlaces
})

const nameArg = Argument.String("name").pipe(Argument.withDescription("The skill's name, as the prompt's skills list gives it"))

const task = Flag.String("task").pipe(
  Flag.withDescription("The task you fetch it for, logged with the skill; default AGENT_BOARD_TASK"),
  Flag.withSchema(TaskId),
  Flag.optional,
)

export const skillShow = Command.make(
  "show",
  { name: nameArg, task, json },
  Effect.fn(function*({ name, task, json }) {
    const taskId = Option.getOrUndefined(Option.orElse(task, () => Option.fromNullishOr(process.env.AGENT_BOARD_TASK || undefined)))
    const remote = yield* remoteMode()
    const skill = Option.isSome(remote)
      ? yield* callGateway(remote.value, "get_skill", { name, ...(taskId === undefined ? {} : { task: taskId as TaskId }) })
      : yield* Effect.gen(function*() {
        const all = findSkills(yield* localPlaces)
        const found = all.find((s) => s.name === name)
        if (found === undefined) {
          return yield* new Refused({
            reason: "NotFound",
            message: `no skill ${name}${all.length === 0 ? "; there are none" : `; there are: ${all.map((s) => s.name).join(", ")}`}`,
          })
        }
        logSkillFetch(skillLogPath(), { task: taskId ?? null, skill: found.name, source: found.source, via: "cli" })
        return found
      })
    if (json) return yield* printJson({ name: skill.name, description: skill.description, text: skill.text })
    yield* Console.log(skill.text.trimEnd())
  }),
).pipe(Command.withDescription("A skill's full text (its SKILL.md), by name: the phase's skills, then the repo's; each fetch is logged with the task"))

export const skillList = Command.make(
  "list",
  { json },
  Effect.fn(function*({ json }) {
    const all = findSkills(yield* localPlaces)
    if (json) return yield* printJson(all.map((s) => ({ name: s.name, description: s.description, source: s.source })))
    if (all.length === 0) return yield* Console.error("no skills: add phases/<phase>/skills/<name>/SKILL.md, or .agents/skills/<name>/SKILL.md in the repo")
    for (const s of all) yield* Console.log(`${s.name}: ${s.description}`)
  }),
).pipe(Command.withDescription("Every skill here, name: description: the phases' (yours first), then the repo's"))

export const skill = Command.make("skill").pipe(
  Command.withDescription("Skills the board serves: a folder with a SKILL.md, a phase's (~/.config/agent-board/phases/<phase>/skills/) or in the task repo"),
  Command.withSubcommands([skillShow, skillList]),
)
