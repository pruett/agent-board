/**
 * Context: the entries in context/org and context/<project>. Settings the runner reads, notes an
 * agent gets in its prompt, and role descriptions (org only). Named Entries because Effect already
 * has a Context module.
 */
import { Context, type DateTime, type Effect, type Option, Schema } from "effect"
import { Role } from "./chain.ts"
import { TaskId } from "./Board.ts"
import { DocKey } from "./Doc.ts"
import type { BoardError, ProtocolError, StaleVersion, UnknownSetting } from "./errors.ts"

/**
 * Where an entry lives: the org, or one project. A project scope naming a request (its task id)
 * reads and writes that request's PRD instead of the project's; everything else is the project's.
 */
export const Scope = Schema.Union([
  Schema.Literal("org"),
  Schema.Struct({ project: Schema.String, request: Schema.optionalKey(TaskId) }),
])
export type Scope = typeof Scope.Type

/**
 * The settings we know: the repo, how the closing review merges (`merge`: `auto` merges without asking
 * the owner, `owner`, the default, asks once), a working directory per machine, and a model per role.
 * None is required.
 */
export const SettingKey = Schema.Union([
  Schema.Literal("repo"),
  Schema.Literal("merge"),
  Schema.TemplateLiteral(["working_directory.", Schema.String]),
  Schema.TemplateLiteral([Role, ".model"]),
])
export type SettingKey = typeof SettingKey.Type

/** The `merge` setting's values: `auto` merges verified and reviewed work without asking the owner; `owner` asks once. */
export const MergeMode = Schema.Literals(["auto", "owner"])
export type MergeMode = typeof MergeMode.Type

/** A setting: one key, one value. */
export const Setting = Schema.Struct({ kind: Schema.Literal("setting"), key: SettingKey, value: Schema.String })
export type Setting = typeof Setting.Type

/** A note: a remembered line, for every role or aimed at one. */
export const Note = Schema.Struct({
  kind: Schema.Literal("note"),
  id: Schema.String,
  text: Schema.String,
  role: Schema.optionalKey(Role),
})
export type Note = typeof Note.Type

/** A role description: how a role behaves, the same in every project. Org scope only. */
export const RoleDescription = Schema.Struct({ kind: Schema.Literal("role"), role: Role, text: Schema.String })
export type RoleDescription = typeof RoleDescription.Type

/**
 * A board document: a project's PRD (key `prd`), one request's (`prd:<request id>`) or the org
 * rules doc (key `rules`). Each write is
 * a new version in the entry's history; its version number counts them.
 */
export const Doc = Schema.Struct({ kind: Schema.Literal("doc"), key: DocKey, text: Schema.String })
export type Doc = typeof Doc.Type

/** The org note that says a project exists; the orchestrator reads it in its prompt. */
export const projectNote = (name: string): string => `Project ${name} exists: its lead works in p/${name}.`

/** The project a note says exists, if it is a project note. */
export const projectOfNote = (text: string): string | undefined =>
  /^Project ([a-z0-9][a-z0-9-]*) exists: its lead works in p\/\1\.$/.exec(text)?.[1]

/** One entry of context: a setting, a note, a role description or a document. */
export const Entry = Schema.Union([Setting, Note, RoleDescription, Doc])
export type Entry = typeof Entry.Type

/** An entry and the scope it came from. */
export type ScopedEntry = Entry & { readonly from: Scope }

/** One past version of an entry: when it was set and by whom. */
export type EntryVersion = Entry & { readonly at: DateTime.Utc; readonly by: string }

/** A document as it is now: its version (0 before the first write) and text (empty before it). */
export interface DocVersion {
  readonly key: DocKey
  readonly version: number
  readonly text: string
  /** When the current version was written and by whom; none before the first write. */
  readonly at: Option.Option<DateTime.Utc>
  readonly by: Option.Option<string>
}

/** What a document write did: the version it replaced, the new one, and the running tasks told. */
export interface DocWritten {
  readonly key: DocKey
  readonly from: number
  readonly to: number
  readonly notified: ReadonlyArray<TaskId>
}

/** Who a session runs as and where; what `resolve` needs to gather its context. */
export interface SessionContext {
  readonly project: Option.Option<string>
  readonly role: Role
  readonly machine: string
}

/** Everything one session needs from context, in one call. */
export interface Resolved {
  /** Effective settings: the project's value over the org's. */
  readonly settings: Readonly<Partial<Record<SettingKey, string>>>
  /** `working_directory.<machine>`, if set. */
  readonly workingDirectory: Option.Option<string>
  /** The role's description from the org, or none. */
  readonly roleDescription: Option.Option<string>
  /** Org and project notes that apply: unaimed, plus those aimed at the role. */
  readonly notes: ReadonlyArray<Note>
}

/** The context verbs: show, set, remember, remove, history; role show, edit, history, reset; documents; resolve. */
export class Entries extends Context.Service<Entries, {
  /** Every entry in a scope. */
  show(scope: Scope): Effect.Effect<ReadonlyArray<ScopedEntry>, BoardError>
  /** Set a setting; an unknown key or a badly shaped value is refused. */
  set(scope: Scope, key: SettingKey, value: string): Effect.Effect<void, ProtocolError | UnknownSetting>
  /** Add a note, for every role or aimed at one. */
  remember(scope: Scope, text: string, role?: Role): Effect.Effect<void, ProtocolError>
  /** Remove a setting by key or a note by id. */
  remove(scope: Scope, keyOrId: string): Effect.Effect<void, ProtocolError>
  /** Every past version of a setting or note, oldest first. */
  history(scope: Scope, keyOrId: string): Effect.Effect<ReadonlyArray<EntryVersion>, BoardError>
  /** A role's current description; none when the board has none and the CLI's default applies. */
  roleShow(role: Role): Effect.Effect<Option.Option<RoleDescription>, BoardError>
  /** Replace a role's description with this text. */
  roleEdit(role: Role, text: string): Effect.Effect<void, ProtocolError>
  /** Every past version of a role's description, oldest first. */
  roleHistory(role: Role): Effect.Effect<ReadonlyArray<EntryVersion>, BoardError>
  /** Drop the board's description for a role, so the CLI's default applies again. */
  roleReset(role: Role): Effect.Effect<void, ProtocolError>
  /** The org's projects: one note each in the org's context, which the orchestrator reads. */
  projects(): Effect.Effect<ReadonlyArray<string>, BoardError>
  /**
   * The projects closed with `closeProject` and not made again. A runner closes only these: a
   * project the board never listed (one made before project notes) is left alone.
   */
  closedProjects(): Effect.Effect<ReadonlyArray<string>, BoardError>
  /** Make a project; false when it already exists. */
  makeProject(name: string): Effect.Effect<boolean, ProtocolError>
  /**
   * Close a project (the owner or the orchestrator): cancel its open tasks, freeing any parent that
   * waits on them, and drop it from the org's projects, so runners close what they keep open for it.
   * Its own context stays, so making it again brings it back. Returns the tasks canceled.
   */
  closeProject(name: string, reason: string): Effect.Effect<ReadonlyArray<TaskId>, ProtocolError>
  /** The scope's document: the org rules doc, or the project's PRD. */
  doc(scope: Scope): Effect.Effect<DocVersion, BoardError>
  /**
   * Replace the scope's document with `text`, as a new version. `read` is the version the writer
   * read (`doc`); when it is no longer current the write is refused with StaleVersion. Each running
   * task in the project (every project, for the rules doc) gets a notice: "PRD v3 → v4: <reason>".
   */
  docUpdate(scope: Scope, text: string, read: number, reason: string): Effect.Effect<DocWritten, ProtocolError | StaleVersion>
  /** Add `text` at the end of one section of the scope's document (made if missing), as `docUpdate` does. */
  docAppend(scope: Scope, section: string, text: string, read: number): Effect.Effect<DocWritten, ProtocolError | StaleVersion>
  /**
   * `remember` into the document: add a line to its Log section on whatever version is current,
   * retrying when another write lands first. Open to every role, as remember is.
   */
  docLog(scope: Scope, text: string): Effect.Effect<DocWritten, ProtocolError | StaleVersion>
  /** Everything one session needs: effective settings, its working directory, its role description, its notes. */
  resolve(session: SessionContext): Effect.Effect<Resolved, BoardError>
}>()("@agent-board/protocol/Entries") {}
