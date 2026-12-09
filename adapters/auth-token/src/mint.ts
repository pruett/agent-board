/**
 * Mints one agent token: `bun adapters/auth-token/src/mint.ts <name> [can]`.
 * Prints the token (give it to the agent, once) and its `[board] tokens` entry (store only that).
 *
 * `can` is optional JSON in a grant's shape, `{"<channel pattern>": ["read", ...] | "all"}`. Without it
 * the entry names none, and the agent gets the default: read, post, react and label on every channel
 * (`{"*": ["read","post","react","label"]}`), never manage or sync, so it can't cancel, block or reopen
 * another agent's task. See adapters/auth-token/README.md.
 */
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, Option, Result } from "effect"
import { Argument, Command } from "effect/cli"
import { agentScope, hashToken } from "./index.ts"

const usage = `usage: bun adapters/auth-token/src/mint.ts <name> ['{"p/suppco/": ["read","post","react","label","manage"]}']
  name: lowercase letters, digits, -   can: optional; default read, post, react, label on every channel`

/** Ends the run with exit code 2 after the message: a usage error, as before. */
const refuse = (...lines: ReadonlyArray<string>) =>
  Effect.forEach(lines, (line) => Console.error(line)).pipe(Effect.andThen(Effect.sync(() => { process.exitCode = 2 })))

/** `can` as a checked structure, or why not. The same check `[board] tokens` gets: patterns and permissions as a structure, then as header text. */
const parseCan = (canJson: string): Result.Result<unknown, string> => {
  let can: unknown
  try {
    can = JSON.parse(canJson)
  } catch (error) {
    return Result.fail(`can must be JSON like {"*": ["read","post"]}: ${error instanceof Error ? error.message : error}`)
  }
  const checked = agentScope(can)
  if (Result.isFailure(checked)) return Result.fail(`can must be JSON like {"*": ["read","post"]}: ${checked.failure}`)
  return Result.succeed(can)
}

const mint = Command.make(
  "mint",
  { name: Argument.String("name"), canJson: Argument.String("can").pipe(Argument.optional) },
  Effect.fn(function*({ name, canJson }) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) return yield* refuse(...usage.split("\n"))
    let can: unknown
    if (Option.isSome(canJson)) {
      const parsed = parseCan(canJson.value)
      if (Result.isFailure(parsed)) return yield* refuse(parsed.failure)
      can = parsed.success
    }
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")
    const entry = { [yield* hashToken(token)]: { id: `token:agent:${name}`, handle: name, ...(can ? { can } : {}) } }
    yield* Console.log(`token (give to ${name}, not stored anywhere):\n${token}\n`)
    yield* Console.log(`[board] tokens entry (merge into the JSON object):\n${JSON.stringify(entry)}`)
    if (!can) yield* Console.log(`\n(no can: ${name} gets read, post, react, label on every channel)`)
  }),
)

Command.runWith(mint, { version: "0.0.0" })(process.argv.slice(2)).pipe(
  Effect.provide(BunServices.layer),
  BunRuntime.runMain({ disableErrorReporting: true }),
)
