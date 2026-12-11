/**
 * Board documents: a project's PRD (`prd show|update|append`; `--request <id>` for one request's
 * own PRD in the project) and the org rules doc (`rules show|update`, rules.ts). Each is stored as a context entry and versioned by its history; every
 * write names the version it read (`--version`, from `show --json`), and a stale one is refused.
 * In remote mode each goes to the gateway's `prd_*`/`rules_*` verb and prints the same.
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
  TaskId,
} from "@agent-board/protocol"
import type { DocChanged, DocShown } from "@agent-board/gateway/verbs"
import { Refused, refused, Usage } from "../errors.ts"
import { file, json, printJson, resolveText, textArg } from "../io.ts"
import { callGateway, type RemoteConfig, remoteOr } from "../remote.ts"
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

const docName = (key: DocKey) => (key === "rules" ? "rules doc" : "PRD")

/** The scope's project and request, as a document's JSON names them; nothing for the org. */
const whereJson = (scope: Scope) =>
  scope === "org" ? {} : { project: scope.project, ...(scope.request === undefined ? {} : { request: scope.request as string }) }

export const docJson = (scope: Scope, d: DocVersion) => ({
  ...whereJson(scope),
  doc: d.key,
  version: d.version,
  text: d.text,
  at: Option.match(d.at, { onNone: () => null, onSome: DateTime.formatIso }),
  by: Option.getOrNull(d.by),
})

const writtenJson = (scope: Scope, w: DocWritten) => ({
  ...whereJson(scope),
  doc: w.key,
  from: w.from,
  version: w.to,
  notified: w.notified,
})

/** A document as shown: `docJson`'s shape, and the gateway's `prd_show`/`rules_show` answer. */
type Shown = { readonly project?: string; readonly request?: string; readonly doc: DocKey; readonly version: number; readonly text: string }

/** A write as `writtenJson` (and the gateway's `prd_update`, `prd_append`, `rules_update`) gives it. */
type Written = { readonly project?: string; readonly request?: string; readonly doc: DocKey; readonly from: number; readonly version: number; readonly notified: ReadonlyArray<string> }

const whereOf = (d: { readonly project?: string; readonly request?: string }) =>
  d.project === undefined ? "the org" : d.request === undefined ? d.project : `request #${d.request} in ${d.project}`

/** The update command for a document, as a hint names it. */
const updateCommand = (d: Shown) =>
  d.doc === "rules" ? "rules update" : d.request === undefined ? "prd update" : `prd update --request ${d.request}`

const writtenLine = (w: Written) =>
  `${docName(w.doc)} of ${whereOf(w)} v${w.from} → v${w.version}` +
  (w.notified.length === 0 ? "; no running tasks to tell" : `; told ${w.notified.map((id) => `#${id}`).join(" ")}`)

/** Print a document: its text on stdout (so it can be edited and written back), its version on stderr. */
const printShown = (d: Shown & { readonly at: string | null; readonly by: string | null }, asJson: boolean) =>
  Effect.gen(function*() {
    if (asJson) return yield* printJson(d)
    if (d.version === 0) return yield* Console.error(`no ${docName(d.doc)} for ${whereOf(d)} yet (v0): write one with ${updateCommand(d)} --version 0`)
    yield* Console.error(`${docName(d.doc)} of ${whereOf(d)}, v${d.version}`)
    yield* Console.log(d.text.trimEnd())
  })

const printWritten = (w: Written, asJson: boolean) => (asJson ? printJson(w) : Console.log(writtenLine(w)))

/**
 * Show the scope's document. In remote mode (on a bot's machine) `remote` reads it through the
 * gateway as the bot's token: `prd_show` in its project, `rules_show` for the org.
 */
export const showDoc = (
  scope: Effect.Effect<Scope, Usage, Caller>,
  asJson: boolean,
  remote: (config: RemoteConfig) => Effect.Effect<typeof DocShown.Type, Refused>,
) =>
  Effect.gen(function*() {
    const d = yield* remoteOr(
      remote,
      asCaller(() =>
        Effect.gen(function*() {
          const s = yield* scope
          const d = yield* Entries.use((e) => e.doc(s)).pipe(Effect.mapError(refused))
          return docJson(s, d)
        })
      ),
    )
    yield* printShown(d, asJson)
  })

/** Replace the scope's document with a file's text, on the version read; in remote mode through the gateway. */
export const updateDoc = (
  scope: Effect.Effect<Scope, Usage, Caller>,
  input: { readonly file: string; readonly version: number; readonly reason: string; readonly json: boolean },
  remote: (config: RemoteConfig, text: string, reason: string) => Effect.Effect<typeof DocChanged.Type, Refused>,
) =>
  Effect.gen(function*() {
    const text = yield* resolveText("document", Option.none(), Option.some(input.file))
    if (input.reason.trim() === "") return yield* new Usage({ message: "give the reason it changes with --reason" })
    const reason = input.reason.trim()
    const w = yield* remoteOr(
      (config) => remote(config, text, reason),
      asCaller(() =>
        Effect.gen(function*() {
          const s = yield* scope
          const w = yield* Entries.use((e) => e.docUpdate(s, text, input.version, reason)).pipe(Effect.mapError(docRefused))
          return writtenJson(s, w)
        })
      ),
    )
    yield* printWritten(w, input.json)
  })

/** The PRD's project: `--project`, else the session's; the org has no PRD. With `--request`, that request's PRD in it. */
const prdScope = (project: Option.Option<string>, request: Option.Option<string>) =>
  Caller.use((caller) =>
    Option.match(Option.orElse(project, () => caller.project), {
      onNone: () => Effect.fail(new Usage({ message: "a PRD belongs to a project: name it with --project" })),
      onSome: (p) =>
        Effect.succeed<Scope>(Option.isSome(request) ? { project: p, request: TaskId.make(request.value) } : { project: p }),
    })
  )

const projectFlag = Flag.String("project").pipe(
  Flag.withDescription("The project; default your session's project (in remote mode, the token's)"),
  Flag.optional,
)

export const requestFlag = Flag.String("request").pipe(
  Flag.withDescription("A request's task id: its own PRD in the project, not the project's PRD"),
  Flag.optional,
)

/**
 * `--project` and `--request` as a gateway verb's input: the token's project when absent (naming
 * another is refused there); the project's PRD when no request.
 */
const projectIn = (project: Option.Option<string>, request: Option.Option<string> = Option.none()) => ({
  ...(Option.isSome(project) ? { project: project.value } : {}),
  ...(Option.isSome(request) ? { request: TaskId.make(request.value) } : {}),
})

export const prdShow = Command.make(
  "show",
  { project: projectFlag, request: requestFlag, json },
  Effect.fn(function*({ project, request, json }) {
    yield* showDoc(prdScope(project, request), json, (r) => callGateway(r, "prd_show", projectIn(project, request)))
  }),
).pipe(Command.withDescription("A project's PRD (or one request's, with --request): its text, and its version (on stderr; in --json)"))

export const prdUpdate = Command.make(
  "update",
  {
    project: projectFlag,
    request: requestFlag,
    reason: reasonFlag,
    file: Flag.String("file").pipe(Flag.withDescription("The file whose text becomes the PRD")),
    version: versionFlag,
    json,
  },
  Effect.fn(function*({ project, request, reason, file, version, json }) {
    yield* updateDoc(
      prdScope(project, request),
      { file, version, reason, json },
      (r, text, why) => callGateway(r, "prd_update", { ...projectIn(project, request), text, version, reason: why }),
    )
  }),
).pipe(Command.withDescription("Replace a project's PRD (or one request's, with --request) with a file's text; running tasks in the project are told"))

export const prdAppend = Command.make(
  "append",
  {
    section: Argument.String("section").pipe(Argument.withDescription("The section to add to (Log, Decisions, …); made if missing")),
    text: textArg("text", "The text to add"),
    project: projectFlag,
    request: requestFlag,
    version: versionFlag,
    file,
    json,
  },
  Effect.fn(function*({ section, text, project, request, version, file, json }) {
    const body = yield* resolveText("text", text, file)
    const w = yield* remoteOr(
      (r) => callGateway(r, "prd_append", { ...projectIn(project, request), section, text: body, version }),
      asCaller(() =>
        Effect.gen(function*() {
          const s = yield* prdScope(project, request)
          const w = yield* Entries.use((e) => e.docAppend(s, section, body, version)).pipe(Effect.mapError(docRefused))
          return writtenJson(s, w)
        })
      ),
    )
    yield* printWritten(w, json)
  }),
).pipe(Command.withDescription("Add text to the end of one section of a project's PRD; running tasks are told"))

export const prd = Command.make("prd").pipe(
  Command.withDescription("A project's PRD: its only memory, versioned; every write names the version it read"),
  Command.withSubcommands([prdShow, prdUpdate, prdAppend]),
)
