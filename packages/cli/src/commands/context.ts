/**
 * Context: projects, settings, notes and role descriptions, all on the board. A command acts on
 * `--project p`, else the session's project, else the org.
 */
import { Console, DateTime, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import {
  Caller,
  contextRefusal,
  Entries,
  type EntryVersion,
  NotAllowed,
  roles,
  type Scope,
  type ScopedEntry,
  type SettingKey,
} from "@agent-board/protocol"
import { agentTexts, loadMachineAgents } from "../agentsConfig.ts"
import { Refused, refused, Usage } from "../errors.ts"
import { file, firstLine, json, printJson, resolveText, textArg } from "../io.ts"
import { asCaller } from "../who.ts"
import { callGateway, remoteMode } from "../remote.ts"
import { docRefused, prd } from "./prd.ts"
import { rules } from "./rules.ts"
import { projectReview } from "./closing.ts"

const projectFlag = Flag.String("project").pipe(
  Flag.withDescription("The project; default your session's project, else the org"),
  Flag.optional,
)

const roleArg = Argument.Literals("role", roles).pipe(Argument.withDescription("The role"))

/** The scope a context command acts on. */
const scopeOf = (project: Option.Option<string>) =>
  Caller.use((caller) =>
    Effect.succeed<Scope>(
      Option.match(Option.orElse(project, () => caller.project), {
        onNone: () => "org",
        onSome: (p) => ({ project: p }),
      }),
    )
  )

const scopeName = (scope: Scope) => (scope === "org" ? "org" : scope.project)

const entryLine = (e: ScopedEntry | EntryVersion): string => {
  switch (e.kind) {
    case "setting":
      return `setting ${e.key} = ${e.value}`
    case "note":
      return `note ${e.id}${e.role ? ` (for ${e.role})` : ""}: ${firstLine(e.text, 200)}`
    case "role":
      return `role ${e.role}: ${firstLine(e.text)}`
    case "doc":
      return `doc ${e.key}: ${firstLine(e.text)} (${e.key} show prints it)`
  }
}

const versionJson = (v: EntryVersion) => ({ ...v, at: DateTime.formatIso(v.at) })

const versionLine = (v: EntryVersion) => `${DateTime.formatIso(v.at)} ${v.by}: ${entryLine(v)}`

/** A project name: lowercase letters, digits and `-`; it becomes part of channel names. */
const projectName = /^[a-z0-9][a-z0-9-]{0,39}$/

export const projectNew = Command.make(
  "new",
  { name: Argument.String("name").pipe(Argument.withDescription("The project's name: lowercase letters, digits, -")), json },
  Effect.fn(function*({ name, json }) {
    if (!projectName.test(name)) {
      return yield* new Usage({ message: `a project name is 1-40 lowercase letters, digits or -, starting with a letter or digit` })
    }
    const made = yield* asCaller(() => Entries.use((e) => e.makeProject(name)).pipe(Effect.mapError(refused)))
    if (json) return yield* printJson({ project: name, made })
    yield* Console.log(made ? `project ${name} made` : `project ${name} already exists`)
  }),
).pipe(Command.withDescription("Make a project: the orchestrator learns of it"))

export const projectClose = Command.make(
  "close",
  {
    name: Argument.String("name").pipe(Argument.withDescription("The project")),
    reason: Argument.String("reason").pipe(Argument.withDescription("Why it closes"), Argument.withDefault("closed by the owner")),
    json,
  },
  Effect.fn(function*({ name, reason, json }) {
    const canceled = yield* asCaller(() => Entries.use((e) => e.closeProject(name, reason)).pipe(Effect.mapError(refused)))
    if (json) return yield* printJson({ project: name, canceled })
    yield* Console.log(
      `project ${name} closed; ${canceled.length === 0 ? "no open tasks" : `canceled ${canceled.map((id) => `#${id}`).join(" ")}`}` +
        "; runners close its sessions within a minute",
    )
  }),
).pipe(Command.withDescription("Owner or orchestrator: cancel a project's open tasks and close its sessions; `project new` brings it back"))

export const projectList = Command.make(
  "list",
  { json },
  Effect.fn(function*({ json }) {
    const all = yield* asCaller(() => Entries.use((e) => e.projects()).pipe(Effect.mapError(refused)))
    if (json) return yield* printJson({ projects: all })
    yield* Console.log(all.length === 0 ? "no projects" : all.join("\n"))
  }),
).pipe(Command.withDescription("The org's open projects"))

export const project = Command.make("project").pipe(
  Command.withDescription("Projects"),
  Command.withSubcommands([projectNew, projectList, projectReview, projectClose]),
)

export const settingSet = Command.make(
  "set",
  {
    key: Argument.String("key").pipe(Argument.withDescription("repo, merge (auto or owner), working_directory.<machine> or <role>.model")),
    value: Argument.String("value").pipe(Argument.withDescription("The value")),
    project: projectFlag,
    json,
  },
  Effect.fn(function*({ key, value, project, json }) {
    const scope = yield* asCaller(() =>
      Effect.gen(function*() {
        const scope = yield* scopeOf(project)
        // The board refuses a key it does not know, with the reason.
        yield* Entries.use((e) => e.set(scope, key as SettingKey, value))
        return scope
      }).pipe(Effect.mapError(refused))
    )
    if (json) return yield* printJson({ scope: scopeName(scope), key, value })
    yield* Console.log(`set ${key} = ${value} in ${scopeName(scope)}`)
  }),
).pipe(Command.withDescription("Set a setting in a project or the org; an unknown key is refused"))

export const setting = Command.make("setting").pipe(
  Command.withDescription("Settings the runner reads"),
  Command.withSubcommands([settingSet]),
)

export const remember = Command.make(
  "remember",
  {
    text: textArg("text", "The note"),
    project: projectFlag,
    role: Flag.Literals("role", roles).pipe(Flag.withDescription("Aim the note at one role"), Flag.optional),
    file,
    json,
  },
  Effect.fn(function*({ text, project, role, file, json }) {
    const body = yield* resolveText("note", text, file)
    const remote = yield* remoteMode()
    if (Option.isSome(remote)) {
      // The gateway aims a note with no role at the bot's own role, and says where it went.
      const went = yield* callGateway(remote.value, "remember", {
        text: body,
        ...(Option.isSome(role) ? { role: role.value } : {}),
        ...(Option.isSome(project) ? { project: project.value } : {}),
      })
      if (json) return yield* printJson({ scope: went.project, role: went.role })
      return yield* Console.log(`remembered in ${went.project} for ${went.role}`)
    }
    if (Option.isNone(role)) {
      // The project's memory is its PRD, the org's its rules doc: the note goes in their Log section.
      const { scope, written } = yield* asCaller(() =>
        Effect.gen(function*() {
          const scope = yield* scopeOf(project).pipe(Effect.mapError(refused))
          const written = yield* Entries.use((e) => e.docLog(scope, body)).pipe(Effect.mapError(docRefused))
          return { scope, written }
        })
      )
      if (json) return yield* printJson({ scope: scopeName(scope), doc: written.key, version: written.to })
      return yield* Console.log(`remembered in ${scopeName(scope)}: added to the ${written.key === "rules" ? "rules doc" : "PRD"}'s Log, v${written.to}`)
    }
    // A note aimed at one role stays a note of its own: a document is the same for every role.
    const scope = yield* asCaller(() =>
      Effect.gen(function*() {
        const scope = yield* scopeOf(project)
        yield* Entries.use((e) => e.remember(scope, body, Option.getOrUndefined(role)))
        return scope
      }).pipe(Effect.mapError(refused))
    )
    if (json) return yield* printJson({ scope: scopeName(scope), ...(Option.isSome(role) ? { role: role.value } : {}) })
    yield* Console.log(`remembered in ${scopeName(scope)}${Option.isSome(role) ? ` for ${role.value}` : ""}`)
  }),
).pipe(Command.withDescription("Remember a line: it goes in the project's PRD Log (the org rules doc's, without a project); --role keeps a note aimed at one role"))

export const contextShow = Command.make(
  "show",
  { project: projectFlag, json },
  Effect.fn(function*({ project, json }) {
    const remote = yield* remoteMode()
    const entries: ReadonlyArray<ScopedEntry> = Option.isSome(remote)
      ? yield* callGateway(remote.value, "context", Option.isSome(project) ? { project: project.value } : {})
      : yield* asCaller(() =>
        scopeOf(project).pipe(
          Effect.flatMap((scope) => Entries.use((e) => e.show(scope))),
          Effect.mapError(refused),
        )
      )
    if (json) return yield* printJson(entries)
    if (entries.length === 0) return yield* Console.log("no context here yet")
    for (const e of entries) yield* Console.log(entryLine(e))
  }),
).pipe(Command.withDescription("Every setting, note and role description in a scope"))

const keyOrId = Argument.String("key-or-id").pipe(Argument.withDescription("A setting's key or a note's id"))

export const contextRemove = Command.make(
  "remove",
  { keyOrId, project: projectFlag, json },
  Effect.fn(function*({ keyOrId, project, json }) {
    const scope = yield* asCaller(() =>
      scopeOf(project).pipe(
        Effect.tap((scope) => Entries.use((e) => e.remove(scope, keyOrId))),
        Effect.mapError(refused),
      )
    )
    if (json) return yield* printJson({ scope: scopeName(scope), removed: keyOrId })
    yield* Console.log(`removed ${keyOrId} from ${scopeName(scope)}`)
  }),
).pipe(Command.withDescription("Remove a setting or note; its history stays"))

export const contextHistory = Command.make(
  "history",
  { keyOrId, project: projectFlag, json },
  Effect.fn(function*({ keyOrId, project, json }) {
    const versions = yield* asCaller(() =>
      scopeOf(project).pipe(
        Effect.flatMap((scope) => Entries.use((e) => e.history(scope, keyOrId))),
        Effect.mapError(refused),
      )
    )
    if (json) return yield* printJson(versions.map(versionJson))
    for (const v of versions) yield* Console.log(versionLine(v))
  }),
).pipe(Command.withDescription("Every past version of a setting or note"))

export const context = Command.make("context").pipe(
  Command.withDescription("Read and change context"),
  Command.withSubcommands([contextShow, contextRemove, contextHistory]),
)

export const roleShow = Command.make(
  "show",
  { role: roleArg, json },
  Effect.fn(function*({ role, json }) {
    const found = yield* asCaller(() => Entries.use((e) => e.roleShow(role)).pipe(Effect.mapError(refused)))
    // No board description: the one in this machine's config.toml ([prompt.roles]).
    const text = Option.isSome(found)
      ? found.value.text
      : role === "owner"
      ? undefined
      : (yield* loadMachineAgents().pipe(Effect.flatMap(agentTexts))).roles[role]
    const source = Option.isSome(found) ? "board" : "config"
    if (text === undefined) return yield* new Refused({ message: `the ${role} has no role description` })
    if (json) return yield* printJson({ role, source, text })
    yield* Console.log(text.trimEnd())
  }),
).pipe(Command.withDescription("A role's description: the board's, else the one in config.toml [prompt.roles]"))

export const roleEdit = Command.make(
  "edit",
  {
    role: roleArg,
    file: Flag.String("file").pipe(Flag.withDescription("The file whose text becomes the new description")),
    json,
  },
  Effect.fn(function*({ role, file, json }) {
    const text = yield* resolveText("role description", Option.none(), Option.some(file))
    yield* asCaller(() => Entries.use((e) => e.roleEdit(role, text)).pipe(Effect.mapError(refused)))
    if (json) return yield* printJson({ role, source: "board" })
    yield* Console.log(`the ${role}'s description is now the text of ${file}`)
  }),
).pipe(Command.withDescription("Replace a role's description with a file's text"))

export const roleHistory = Command.make(
  "history",
  { role: roleArg, json },
  Effect.fn(function*({ role, json }) {
    const versions = yield* asCaller(() => Entries.use((e) => e.roleHistory(role)).pipe(Effect.mapError(refused)))
    if (json) return yield* printJson(versions.map(versionJson))
    if (versions.length === 0) return yield* Console.log(`the ${role} has only the built-in description`)
    for (const v of versions) yield* Console.log(versionLine(v))
  }),
).pipe(Command.withDescription("Every version of a role's description on the board"))

export const roleReset = Command.make(
  "reset",
  { role: roleArg, json },
  Effect.fn(function*({ role, json }) {
    yield* asCaller(() => Entries.use((e) => e.roleReset(role)).pipe(Effect.mapError(refused)))
    if (json) return yield* printJson({ role, source: "built-in" })
    yield* Console.log(`the ${role} uses the built-in description again`)
  }),
).pipe(Command.withDescription("Drop the board's description so the built-in one applies"))

export const roleCommand = Command.make("role").pipe(
  Command.withDescription("Role descriptions"),
  Command.withSubcommands([roleShow, roleEdit, roleHistory, roleReset]),
)

export const contextCommands = [project, setting, remember, context, roleCommand, prd, rules] as const
