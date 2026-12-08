/** `prompt show` renders the prompt and command a session of one role would start with. */
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Entries, Read, TaskId } from "@agent-board/protocol"
import { buildPrompt, sessionEnv } from "@agent-board/runner"
import { manual } from "../assets.ts"
import { agentRoles, agentTexts, loadMachineAgents, rolePrompt, sessionAgent } from "../agentsConfig.ts"
import { refused } from "../errors.ts"
import { readSettings } from "../settings.ts"
import { asCaller } from "../who.ts"

export const show = Command.make(
  "show",
  {
    role: Argument.Literals("role", agentRoles).pipe(Argument.withDescription("The role")),
    task: Flag.String("task").pipe(
      Flag.withDescription("Render it for this task, from the board; default a placeholder task"),
      Flag.withSchema(TaskId),
      Flag.optional,
    ),
  },
  Effect.fn(function*({ role, task }) {
    const settings = yield* readSettings()
    const agents = yield* loadMachineAgents()
    const texts = yield* agentTexts(agents)
    const rendered = yield* Option.match(task, {
      onNone: () =>
        Effect.gen(function*() {
          const agent = yield* sessionAgent(agents, role)
          return {
            agent,
            prompt: buildPrompt({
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
              Effect.map((agent) => ({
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
              })),
            )
          ),
        ),
    })
    const { agent, prompt } = rendered
    yield* Console.log(
      [
        `# harness: ${agent.harness}${agent.model === undefined ? "" : ` · model: ${agent.model}`}`,
        `# command: ${agent.command.join(" ")}`,
        ...(agent.unset.length === 0 ? [] : [`# unset: ${agent.unset.join(", ")}`]),
        `# words: ${prompt.split(/\s+/).filter(Boolean).length}`,
        "",
      ].join("\n"),
    )
    yield* Console.log(prompt.trimEnd())
  }),
).pipe(Command.withDescription("Print the prompt and command a session of this role would start with"))

export const prompt = Command.make("prompt").pipe(
  Command.withDescription("The prompt a session gets; edit it with agent-board config init and config.toml"),
  Command.withSubcommands([show]),
)

export const promptCommands = [prompt] as const
