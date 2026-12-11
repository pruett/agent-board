/**
 * Board documents: a project's PRD (`prd show|update|append`) and the org rules doc (`rules
 * show|update`, rules.ts). Each is stored as a context entry and versioned by its history; every
 * write names the version it read (`--version`, from `show --json`), and a stale one is refused.
 */
import { Console, DateTime, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import {
  Caller,
  type DocKey,
  type DocVersion,
  type DocWritten,
  Entries,
  type ProtocolError,
  type Scope,
  type StaleVersion,
} from "@agent-board/protocol"
import { Refused, refused, Usage } from "../errors.ts"
import { file, json, printJson, resolveText, textArg } from "../io.ts"
import { asCaller } from "../who.ts"

/** A document error as the refusal the CLI prints; a stale write says to re-read. */
export const docRefused = (error: ProtocolError | StaleVersion): Refused =>
  error._tag === "StaleVersion" ? new Refused({ message: `refused: ${error.reason}`, reason: error._tag }) : refused(error)

export const versionFlag = Flag.Int("version").pipe(
  Flag.withDescription("The version you read (from show --json); a write on an older one is refused"),
)

export const reasonFlag = Flag.String("reason").pipe(
  Flag.withDescription("Why it changes; running tasks are told: \"PRD v3 → v4: <reason>\""),
)

const docName = (key: DocKey) => (key === "prd" ? "PRD" : "rules doc")

const where = (scope: Scope) => (scope === "org" ? "the org" : scope.project)

export const docJson = (scope: Scope, d: DocVersion) => ({
  ...(scope === "org" ? {} : { project: scope.project }),
  doc: d.key,
  version: d.version,
  text: d.text,
  at: Option.match(d.at, { onNone: () => null, onSome: DateTime.formatIso }),
  by: Option.getOrNull(d.by),
})

const writtenJson = (scope: Scope, w: DocWritten) => ({
  ...(scope === "org" ? {} : { project: scope.project }),
  doc: w.key,
  from: w.from,
  version: w.to,
  notified: w.notified,
})

const writtenLine = (scope: Scope, w: DocWritten) =>
  `${docName(w.key)} of ${where(scope)} v${w.from} → v${w.to}` +
  (w.notified.length === 0 ? "; no running tasks to tell" : `; told ${w.notified.map((id) => `#${id}`).join(" ")}`)

/** Show the scope's document: its text on stdout (so it can be edited and written back), its version on stderr. */
export const showDoc = (scope: Effect.Effect<Scope, Usage, Caller>, asJson: boolean) =>
  Effect.gen(function*() {
    const { s, d } = yield* asCaller(() =>
      Effect.gen(function*() {
        const s = yield* scope
        const d = yield* Entries.use((e) => e.doc(s)).pipe(Effect.mapError(refused))
        return { s, d }
      })
    )
    if (asJson) return yield* printJson(docJson(s, d))
    if (d.version === 0) return yield* Console.error(`no ${docName(d.key)} for ${where(s)} yet (v0): write one with ${d.key} update --version 0`)
    yield* Console.error(`${docName(d.key)} of ${where(s)}, v${d.version}`)
    yield* Console.log(d.text.trimEnd())
  })

/** Replace the scope's document with a file's text, on the version read. */
export const updateDoc = (
  scope: Effect.Effect<Scope, Usage, Caller>,
  input: { readonly file: string; readonly version: number; readonly reason: string; readonly json: boolean },
) =>
  Effect.gen(function*() {
    const text = yield* resolveText("document", Option.none(), Option.some(input.file))
    if (input.reason.trim() === "") return yield* new Usage({ message: "give the reason it changes with --reason" })
    const { s, w } = yield* asCaller(() =>
      Effect.gen(function*() {
        const s = yield* scope
        const w = yield* Entries.use((e) => e.docUpdate(s, text, input.version, input.reason.trim())).pipe(Effect.mapError(docRefused))
        return { s, w }
      })
    )
    if (input.json) return yield* printJson(writtenJson(s, w))
    yield* Console.log(writtenLine(s, w))
  })

/** The PRD's project: `--project`, else the session's; the org has no PRD. */
const prdScope = (project: Option.Option<string>) =>
  Caller.use((caller) =>
    Option.match(Option.orElse(project, () => caller.project), {
      onNone: () => Effect.fail(new Usage({ message: "a PRD belongs to a project: name it with --project" })),
      onSome: (p) => Effect.succeed<Scope>({ project: p }),
    })
  )

const projectFlag = Flag.String("project").pipe(
  Flag.withDescription("The project; default your session's project"),
  Flag.optional,
)

export const prdShow = Command.make(
  "show",
  { project: projectFlag, json },
  Effect.fn(function*({ project, json }) {
    yield* showDoc(prdScope(project), json)
  }),
).pipe(Command.withDescription("A project's PRD: its text, and its version (on stderr; in --json)"))

export const prdUpdate = Command.make(
  "update",
  {
    project: projectFlag,
    reason: reasonFlag,
    file: Flag.String("file").pipe(Flag.withDescription("The file whose text becomes the PRD")),
    version: versionFlag,
    json,
  },
  Effect.fn(function*({ project, reason, file, version, json }) {
    yield* updateDoc(prdScope(project), { file, version, reason, json })
  }),
).pipe(Command.withDescription("Replace a project's PRD with a file's text; running tasks in the project are told"))

export const prdAppend = Command.make(
  "append",
  {
    section: Argument.String("section").pipe(Argument.withDescription("The section to add to (Log, Decisions, …); made if missing")),
    text: textArg("text", "The text to add"),
    project: projectFlag,
    version: versionFlag,
    file,
    json,
  },
  Effect.fn(function*({ section, text, project, version, file, json }) {
    const body = yield* resolveText("text", text, file)
    const { s, w } = yield* asCaller(() =>
      Effect.gen(function*() {
        const s = yield* prdScope(project)
        const w = yield* Entries.use((e) => e.docAppend(s, section, body, version)).pipe(Effect.mapError(docRefused))
        return { s, w }
      })
    )
    if (json) return yield* printJson(writtenJson(s, w))
    yield* Console.log(writtenLine(s, w))
  }),
).pipe(Command.withDescription("Add text to the end of one section of a project's PRD; running tasks are told"))

export const prd = Command.make("prd").pipe(
  Command.withDescription("A project's PRD: its only memory, versioned; every write names the version it read"),
  Command.withSubcommands([prdShow, prdUpdate, prdAppend]),
)
