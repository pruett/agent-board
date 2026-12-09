/**
 * `token new | list | rotate | revoke`: the owner's per-bot tokens. Each fixes one bot's role,
 * project and machine; the gateway signs the bot in as exactly that. The records live in the
 * board's Postgres (`[board] databaseUrl`), hashed; a token's plaintext is printed once, or with
 * `--op` written to 1Password and not printed at all.
 *
 * Owner only: refused inside an agent session (AGENT_BOARD_ROLE set to any other role), and it
 * needs this machine's `[board]` table, which only the board's machine has.
 */
import { Console, Effect, FileSystem, Layer, Option, Path, Redacted, Scope } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import {
  type BotToken,
  BotTokenStore,
  botRoles,
  type IssuedBotToken,
  isBotTokenId,
  issue,
  list as listTokens,
  revoke as revokeToken,
  rotate as rotateToken,
} from "@agent-board/bot-tokens"
import { Refused, Usage } from "../errors.ts"
import { json, printJson } from "../io.ts"
import { opAccountOf } from "../opRef.ts"
import { type OpRun, writeOpSecret } from "../opWrite.ts"
import { readBoardConfig, readRawConfig, settingsPath } from "../settings.ts"

/** Refuse unless the caller is the owner: no agent session may issue or see tokens. */
export const ownerOnly = (env: Readonly<Record<string, string | undefined>> = process.env): Effect.Effect<void, Refused> => {
  const role = env.AGENT_BOARD_ROLE
  return role === undefined || role === "" || role === "owner"
    ? Effect.void
    : Effect.fail(new Refused({ message: `token commands are the owner's; this session is the ${role}`, reason: "NotAllowed" }))
}

/** The store on the `[board]` database, for the length of one command. */
const boardStore: Layer.Layer<BotTokenStore, Refused, FileSystem.FileSystem | Path.Path> = Layer.unwrap(
  Effect.gen(function*() {
    const config = yield* readBoardConfig()
    if (Option.isNone(config)) {
      return yield* new Refused({
        message: `${yield* settingsPath()} has no [board] table: bot tokens live in the board's database, so run token commands on the board's machine`,
      })
    }
    // Loaded here: pg is big, and only token and board commands need it.
    const { layerPostgresUrl } = yield* Effect.promise(() => import("@agent-board/bot-tokens/postgres"))
    return layerPostgresUrl(config.value.databaseUrl).pipe(
      Layer.catchTag("BotTokenStoreError", (e) => Layer.effect(BotTokenStore, Effect.fail(new Refused({ message: e.message })))),
    )
  }),
)

/** A token's scope in words: `implementer in agent-board on devin-1`. */
const scopeOf = (t: BotToken): string =>
  `${t.role}${Option.match(t.project, { onNone: () => "", onSome: (p) => ` in ${p}` })} on ${t.machine}`

const stateOf = (t: BotToken): string =>
  Option.match(t.revoked, {
    onSome: (at) => `revoked ${at.toISOString()}`,
    onNone: () => Option.match(t.lastUsed, { onNone: () => "never used", onSome: (at) => `last used ${at.toISOString()}` }),
  })

/** One token on one line: `bt_0a1b2c3d4e5f  implementer in agent-board on devin-1  "label"  created …, never used`. */
export const tokenLine = (t: BotToken): string =>
  `${t.id}  ${scopeOf(t)}  ${JSON.stringify(t.label)}  created ${t.created.toISOString()}, ${stateOf(t)}`

/** A token as JSON: no hash, no plaintext. */
export const tokenJson = (t: BotToken) => ({
  id: t.id,
  label: t.label,
  role: t.role,
  project: Option.getOrNull(t.project),
  machine: t.machine,
  created: t.created.toISOString(),
  lastUsed: Option.match(t.lastUsed, { onNone: () => null, onSome: (d) => d.toISOString() }),
  revoked: Option.match(t.revoked, { onNone: () => null, onSome: (d) => d.toISOString() }),
})

/** Store errors and the protocol of bot tokens, as refusals. */
const asRefused = <A, R>(effect: Effect.Effect<A, { readonly _tag: string; readonly message: string }, R>) =>
  Effect.mapError(effect, (e) => (e._tag === "Refused" || e._tag === "Usage" ? (e as Refused | Usage) : new Refused({ message: e.message, reason: e._tag })))

/** Print what was issued or rotated: the plaintext once, or where in 1Password it went. */
const showIssued = (verb: "issued" | "rotated", issued: IssuedBotToken, op: Option.Option<string>, asJson: boolean) =>
  Effect.gen(function*() {
    const t = issued.token
    if (asJson) {
      return yield* printJson({
        token: tokenJson(t),
        ...(Option.isSome(op) ? { op: op.value } : { plaintext: Redacted.value(issued.plaintext) }),
      })
    }
    yield* Console.log(`${verb} ${t.id}: ${scopeOf(t)} (${JSON.stringify(t.label)})`)
    if (Option.isSome(op)) return yield* Console.log(`the token is in 1Password at ${op.value}; it was not printed`)
    yield* Console.log(Redacted.value(issued.plaintext))
    yield* Console.log("shown once: give it to the bot now; the board keeps only its sha256")
  })

/** How the bodies reach 1Password: op's account (the config file's `opAccount`), and op itself (faked in tests). */
export type OpDeps = { readonly account?: string | undefined; readonly run?: OpRun }

/** Where the plaintext goes before the store changes: 1Password with `--op`, else nowhere yet (printed after). */
const toOp = (op: Option.Option<string>, deps: OpDeps) => (issued: IssuedBotToken) =>
  Option.isNone(op)
    ? Effect.void
    : writeOpSecret(op.value, issued.plaintext, deps).pipe(Effect.mapError((message) => new Refused({ message })))

const opFlag = Flag.String("op").pipe(
  Flag.withDescription("Write the token to 1Password at op://vault/item/field (op item create or edit) instead of printing it"),
  Flag.optional,
)

const idArg = Argument.String("id").pipe(Argument.withDescription("The token's id, bt_… (token list shows them)"))

const checkId = (id: string) => (isBotTokenId(id) ? Effect.void : Effect.fail(new Usage({ message: `${JSON.stringify(id)} is not a token id; they look like bt_0a1b2c3d4e5f` })))

/** The command bodies, on any store: the commands run them on the board's database, tests on memory. */
export const tokenNew = (o: {
  role: string
  project: Option.Option<string>
  machine: string
  label: Option.Option<string>
  op: Option.Option<string>
  json: boolean
}, deps: OpDeps = {}, env: Readonly<Record<string, string | undefined>> = process.env) =>
  Effect.gen(function*() {
    yield* ownerOnly(env)
    // The plaintext goes to 1Password first: if that fails, nothing is stored.
    const issued = yield* issue({
      role: o.role,
      project: Option.getOrUndefined(o.project),
      machine: o.machine,
      label: Option.getOrUndefined(o.label),
    }, toOp(o.op, deps))
    yield* showIssued("issued", issued, o.op, o.json)
  }).pipe(asRefused)

export const tokenList = (o: { json: boolean }, env: Readonly<Record<string, string | undefined>> = process.env) =>
  Effect.gen(function*() {
    yield* ownerOnly(env)
    const tokens = yield* listTokens
    if (o.json) return yield* printJson(tokens.map(tokenJson))
    if (tokens.length === 0) return yield* Console.log("no bot tokens; agent-board token new issues one")
    for (const t of tokens) yield* Console.log(tokenLine(t))
  }).pipe(asRefused)

export const tokenRotate = (
  o: { id: string; op: Option.Option<string>; json: boolean },
  deps: OpDeps = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
) =>
  Effect.gen(function*() {
    yield* ownerOnly(env)
    yield* checkId(o.id)
    const issued = yield* rotateToken(o.id, toOp(o.op, deps))
    yield* showIssued("rotated", issued, o.op, o.json)
    if (!o.json) yield* Console.log("the old token is refused from now on")
  }).pipe(asRefused)

export const tokenRevoke = (o: { id: string; json: boolean }, env: Readonly<Record<string, string | undefined>> = process.env) =>
  Effect.gen(function*() {
    yield* ownerOnly(env)
    yield* checkId(o.id)
    const t = yield* revokeToken(o.id)
    if (o.json) return yield* printJson(tokenJson(t))
    yield* Console.log(`revoked ${t.id}: ${scopeOf(t)}; the bot is refused from now on`)
  }).pipe(asRefused)

/** The real op, with the config file's account. */
const opDeps: Effect.Effect<OpDeps, Refused, FileSystem.FileSystem | Path.Path> = Effect.map(readRawConfig(), (raw) => ({ account: opAccountOf(raw) }))

/** Run a command body on the board's database. */
const onBoard = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.andThen(ownerOnly(), Effect.provide(body, boardStore))) as Effect.Effect<A, E | Refused, Exclude<Exclude<R, BotTokenStore>, Scope.Scope> | FileSystem.FileSystem | Path.Path>

const newCommand = Command.make(
  "new",
  {
    role: Flag.String("role").pipe(Flag.withDescription(`The bot's role: ${botRoles.join(", ")}`)),
    project: Flag.String("project").pipe(Flag.withDescription("The bot's project; none for the orchestrator"), Flag.optional),
    machine: Flag.String("machine").pipe(Flag.withDescription("The bot's machine name, as the board shows it")),
    label: Flag.String("label").pipe(Flag.withDescription("A note for list; default the role, project and machine"), Flag.optional),
    op: opFlag,
    json,
  },
  (o) => onBoard(Effect.flatMap(opDeps, (deps) => tokenNew(o, deps))),
).pipe(Command.withDescription("Issue a bot token fixed to one role, project and machine; prints it once (or writes it to 1Password with --op)"))

const listCommand = Command.make("list", { json }, (o) => onBoard(tokenList(o))).pipe(
  Command.withDescription("Every bot token: id, role, project, machine, label, created, last used, revoked"),
)

const rotateCommand = Command.make("rotate", { id: idArg, op: opFlag, json }, (o) => onBoard(Effect.flatMap(opDeps, (deps) => tokenRotate(o, deps)))).pipe(
  Command.withDescription("A new token for the same bot; the old one is refused from now on"),
)

const revokeCommand = Command.make("revoke", { id: idArg, json }, (o) => onBoard(tokenRevoke(o))).pipe(
  Command.withDescription("Refuse a bot token from now on; its record stays in list"),
)

export const tokenCommand = Command.make("token").pipe(
  Command.withDescription("The owner's per-bot tokens, for the gateway: issue, list, rotate, revoke"),
  Command.withSubcommands([newCommand, listCommand, rotateCommand, revokeCommand]),
)
