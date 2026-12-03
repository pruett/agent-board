/** `prompt init` writes this machine's prompt template and role files; `prompt show` renders one. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Entries, Read, roles, TaskId } from "@agent-board/protocol"
import { agentCommand, buildPrompt, defaultTemplate, sessionEnv } from "@agent-board/runner"
import { builtInRole, manual } from "../assets.ts"
import { Refused, refused } from "../errors.ts"
import { readRoleConfig, rolePath, templatePath } from "../roleConfig.ts"
import { readSettings } from "../settings.ts"
import { asCaller } from "../who.ts"

const agentRoles = roles.filter((r) => r !== "owner")

/** A role file as `prompt init` writes it: commented settings, then the built-in prompt. */
const roleFile = (body: string) =>
  `---
# Runtime settings for this role on this machine; uncomment to use. They win over the board's.
# model: opus
# command: [claude, --permission-mode, acceptEdits]
# env:
#   SOME_VAR: value
---
${body.trim()}
`

const write = (path: string, text: string, force: boolean) =>
  Effect.try({
    try: () => {
      if (existsSync(path) && !force) return false
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, text)
      return true
    },
    catch: (cause) => new Refused({ message: `could not write ${path}: ${String(cause)}` }),
  })

export const init = Command.make(
  "init",
  { force: Flag.Boolean("force").pipe(Flag.withDescription("Replace files that exist"), Flag.withDefault(false)) },
  Effect.fn(function*({ force }) {
    const files: Array<[string, string]> = [
      [templatePath(), defaultTemplate],
      ...agentRoles.map((r): [string, string] => [rolePath(r), roleFile(builtInRole(r) ?? "")]),
    ]
    for (const [path, text] of files) {
      const wrote = yield* write(path, text, force)
      yield* Console.log(`${wrote ? "wrote" : "kept "} ${path}`)
    }
  }),
).pipe(Command.withDescription("Write this machine's prompt template and role files to edit; keeps any that exist unless --force"))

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
    const local = yield* readRoleConfig(role).pipe(Effect.mapError((e) => new Refused({ message: e.reason })))
    const settings = yield* readSettings()
    const rendered = yield* Option.match(task, {
      onNone: () =>
        Effect.succeed({
          prompt: buildPrompt({
            ...(local.template === undefined ? {} : { template: local.template }),
            manual,
            role,
            roleDescription: local.prompt ?? builtInRole(role) ?? "",
            notes: [],
            taskText: "## Task <id>\n\n(the task, its brief and its thread go here)",
            env: { AGENT_BOARD_ROLE: role, AGENT_BOARD_MACHINE: settings.machine, ...local.env },
          }),
          command: local.command ?? settings.commands?.[role] ?? ["claude"],
          model: Option.fromNullishOr(local.model),
        }),
      onSome: (id) =>
        asCaller(() =>
          Effect.gen(function*() {
            const thread = yield* Read.use((r) => r.thread(id))
            const resolved = yield* Entries.use((e) => e.resolve({ project: thread.task.project, role, machine: settings.machine }))
            const settingsOf = local.model === undefined
              ? resolved
              : { ...resolved, settings: { ...resolved.settings, [`${role}.model`]: local.model } }
            const env = { ...sessionEnv({ task: thread.task, machine: settings.machine }), ...local.env }
            return {
              prompt: buildPrompt({
                ...(local.template === undefined ? {} : { template: local.template }),
                manual,
                role,
                roleDescription: local.prompt ?? Option.getOrElse(resolved.roleDescription, () => builtInRole(role) ?? ""),
                notes: resolved.notes,
                thread,
                env,
              }),
              command: agentCommand(role, settingsOf, local.command === undefined ? settings.commands : { ...settings.commands, [role]: local.command }),
              model: Option.none<string>(),
            }
          }).pipe(Effect.mapError(refused))
        ),
    })
    const command = Option.match(rendered.model, { onNone: () => rendered.command, onSome: (m) => [...rendered.command, "--model", m] })
    yield* Console.log(`# command: ${command.join(" ")}\n# words: ${rendered.prompt.split(/\s+/).filter(Boolean).length}\n`)
    yield* Console.log(rendered.prompt.trimEnd())
  }),
).pipe(Command.withDescription("Print the prompt and command a session of this role would start with"))

export const prompt = Command.make("prompt").pipe(
  Command.withDescription("This machine's prompt template and role files (~/.config/agent-board/prompt.md, roles/<role>.md)"),
  Command.withSubcommands([init, show]),
)

export const promptCommands = [prompt] as const
