/**
 * `prompt show` renders the prompt a session would start with: for a role (with the command it
 * runs), or for a phase (its prompt.md as the whole head, the placeholders the runner can fill
 * filled). A role with a `phase` shows that phase's prompt.
 */
import { Console, Effect, Option, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Entries, type Note, type PhaseDocs, phaseDocs, Read, type Role, type Thread, TaskId } from "@agent-board/protocol"
import { type AgentsConfig, agentPhasePrompt, buildPrompt, sessionEnv } from "@agent-board/runner"
import { manual } from "../assets.ts"
import { agentRoles, agentTexts, loadMachineAgents, rolePrompt, sessionAgent } from "../agentsConfig.ts"
import { Refused, refused } from "../errors.ts"
import { readSettings } from "../settings.ts"
import { asCaller } from "../who.ts"

const isRole = (name: string): name is (typeof agentRoles)[number] => (agentRoles as ReadonlyArray<string>).includes(name)

/** A phase's prompt, as a refusal when the phase is unknown. */
const phasePrompt = (
  agents: AgentsConfig,
  phase: string,
  context: { readonly role?: Role; readonly notes?: ReadonlyArray<Note>; readonly thread?: Thread } & Partial<PhaseDocs> = {},
): Effect.Effect<string, Refused> => {
  const built = agentPhasePrompt(agents, { phase, ...context })
  return Result.isFailure(built) ? Effect.fail(new Refused({ message: built.failure.reason })) : Effect.succeed(built.success)
}

export const show = Command.make(
  "show",
  {
    name: Argument.String("name").pipe(
      Argument.withDescription(`A role (${agentRoles.join(", ")}) or a phase (plan, build, ... as in config.toml [pipeline])`),
    ),
    task: Flag.String("task").pipe(
      Flag.withDescription("Render it for this task, from the board; default a placeholder task"),
      Flag.withSchema(TaskId),
      Flag.optional,
    ),
  },
  Effect.fn(function*({ name, task }) {
    const agents = yield* loadMachineAgents()
    if (!isRole(name)) {
      if (agents.phases === undefined) return yield* new Refused({ message: agents.phasesError ?? "no phases loaded" })
      const broken = agents.phases.broken?.[name]
      if (broken !== undefined) return yield* new Refused({ message: broken })
      if (agents.phases.phases[name] === undefined) {
        const phases = Object.keys(agents.phases.phases)
        return yield* new Refused({ message: `${name} is neither a role (${agentRoles.join(", ")}) nor a phase (${phases.join(", ")})` })
      }
      const prompt = yield* Option.match(task, {
        onNone: () => phasePrompt(agents, name),
        onSome: (id) =>
          // The task's thread, and the PRD, rules doc and open projects its prompt is filled from.
          asCaller(() =>
            Read.use((r) => r.thread(id)).pipe(
              Effect.mapError(refused),
              Effect.flatMap((thread) => phaseDocs(thread.task.project, thread.request).pipe(Effect.map((docs) => ({ thread, ...docs })))),
              // A project-level task (no Tasks row) reads the project whole (a request's, only that request), as the runner does.
              Effect.flatMap((context) =>
                context.thread.row === undefined && Option.isSome(context.thread.task.project)
                  ? Read.use((r) => r.report(Option.getOrThrow(context.thread.task.project), context.thread.request)).pipe(
                    Effect.mapError(refused),
                    Effect.map((report) => ({ ...context, report })),
                  )
                  : Effect.succeed(context)
              ),
            )
          ).pipe(Effect.flatMap((context) => phasePrompt(agents, name, context))),
      })
      const phase = agents.phases!.phases[name]!.config
      yield* Console.log(
        [
          `# phase: ${name} · takes: ${phase.takes} · output: ${phase.output} · time box: ${phase.time_box}`,
          `# words: ${prompt.split(/\s+/).filter(Boolean).length}`,
          "",
        ].join("\n"),
      )
      return yield* Console.log(prompt.trimEnd())
    }
    const role = name
    const settings = yield* readSettings()
    const texts = yield* agentTexts(agents)
    const rendered = yield* Option.match(task, {
      onNone: () =>
        Effect.gen(function*() {
          const agent = yield* sessionAgent(agents, role)
          return {
            agent,
            prompt: agent.phase !== undefined
              ? yield* phasePrompt(agents, agent.phase, { role })
              : buildPrompt({
                texts,
                ...(agent.template === undefined ? {} : { template: agent.template }),
                manual,
                role,
                roleDescription: rolePrompt(agent, role, texts),
                notes: [],
                taskText: "## Task <id>\n\n(the task, its brief and its thread go here)",
                env: { AGENT_BOARD_ROLE: role, AGENT_BOARD_MACHINE: settings.machine, ...agent.promptEnv },
              }),
          }
        }),
      onSome: (id) =>
        asCaller(() =>
          Effect.gen(function*() {
            const thread = yield* Read.use((r) => r.thread(id))
            const resolved = yield* Entries.use((e) => e.resolve({ project: thread.task.project, role, machine: settings.machine }))
            return { thread, resolved }
          }).pipe(Effect.mapError(refused))
        ).pipe(
          Effect.flatMap(({ thread, resolved }) =>
            sessionAgent(agents, role, resolved.settings).pipe(
              Effect.flatMap((agent) =>
                agent.phase !== undefined
                  ? phasePrompt(agents, agent.phase, { role, notes: resolved.notes, thread }).pipe(
                    Effect.map((prompt) => ({ agent, prompt })),
                  )
                  : Effect.succeed({
                    agent,
                    prompt: buildPrompt({
                      texts,
                      ...(agent.template === undefined ? {} : { template: agent.template }),
                      manual,
                      role,
                      roleDescription: rolePrompt(agent, role, texts, resolved.roleDescription),
                      notes: resolved.notes,
                      thread,
                      env: { ...sessionEnv({ task: thread.task, machine: settings.machine }), ...agent.promptEnv },
                    }),
                  })
              ),
            )
          ),
        ),
    })
    const { agent, prompt } = rendered
    yield* Console.log(
      [
        `# harness: ${agent.harness}${agent.model === undefined ? "" : ` · model: ${agent.model}`}`,
        `# command: ${agent.command.join(" ")}`,
        ...(agent.phase === undefined ? [] : [`# phase: ${agent.phase}`]),
        ...(agent.unset.length === 0 ? [] : [`# unset: ${agent.unset.join(", ")}`]),
        `# words: ${prompt.split(/\s+/).filter(Boolean).length}`,
        "",
      ].join("\n"),
    )
    yield* Console.log(prompt.trimEnd())
  }),
).pipe(Command.withDescription("Print the prompt a session of this role or phase would start with (for a role, its command too)"))

export const prompt = Command.make("prompt").pipe(
  Command.withDescription("The prompt a session gets; edit it with agent-board config init and config.toml, or the files in phases/"),
  Command.withSubcommands([show]),
)

export const promptCommands = [prompt] as const
