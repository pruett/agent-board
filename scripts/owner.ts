/**
 * `bun run owner …`: the owner's side of the board from any machine (BOARD_TOKEN is the owner's).
 *   post "<text>" [--to <project>]   to the orchestrator in hq, or with --to, to that project's lead
 *   inbox [--follow] [--json]        what waits on you; --follow keeps printing changes
 *   answer <id> "<text>"             reply to a question, which wakes the orchestrator
 *   rules [--project <p>]            the live rules: all, or the org's and one project's
 * --json prints one JSON object per line (the `Update` and `Rule` contracts in @board/owner), for adapters:
 * a Rex pane, a Herdr popup, a notifier. Settings: `.env` (see ./env.ts), plus OWNER (default pruett).
 */
import { join } from "node:path"
import { Cause, Effect, Exit, Schema, Stream } from "effect"
import { type Item, Owner, Rule, Update } from "@board/owner"
import { repoRoot } from "./env.ts"

const usage = `usage: bun run owner post "<text>" [--to <project>] | inbox [--follow] [--json] | answer <id> "<text>" | rules [--project <p>] [--json]`
const [command = "", ...rest] = process.argv.slice(2)
const flag = (name: string) => rest.includes(name)
const option = (name: string) => {
  const i = rest.indexOf(name)
  return i === -1 ? undefined : rest[i + 1]
}
const positional = rest.filter((arg, i) => !arg.startsWith("--") && !rest[i - 1]?.startsWith("--to"))
const json = flag("--json")
const encode = Schema.encodeSync(Update)
const encodeRule = Schema.encodeSync(Rule)

const show = (item: Item) =>
  `#${item.id}  ${item.from} asks${item.waitingOn === "orchestrator" ? " (answered, waiting on the orchestrator)" : ""}: ${item.question.split("\n")[0]}`
const print = (update: Update) =>
  console.log(json ? JSON.stringify(encode(update)) : update.type === "open" ? show(update.item) : `#${update.id}  closed`)

const program = Effect.gen(function*() {
  const owner = yield* Owner
  switch (command) {
    case "post": {
      const [text] = positional
      if (text === undefined) return yield* Effect.die(usage)
      const id = yield* owner.post(text, option("--to"))
      console.log(json ? JSON.stringify({ id }) : `posted #${id}`)
      return
    }
    case "answer": {
      const [id, text] = positional
      if (id === undefined || text === undefined) return yield* Effect.die(usage)
      const reply = yield* owner.answer(id, text)
      console.log(json ? JSON.stringify({ id: reply }) : `answered #${id} with #${reply}`)
      return
    }
    case "inbox": {
      if (flag("--follow")) return yield* Stream.runForEach(owner.follow, (u) => Effect.sync(() => print(u)))
      const items = yield* owner.inbox
      for (const item of items) print({ type: "open", item })
      if (!json && items.length === 0) console.log("nothing waits on you")
      return
    }
    case "rules": {
      const project = option("--project")
      if (flag("--project") && project === undefined) return yield* Effect.die(usage)
      const rules = yield* owner.rules(project)
      for (const rule of rules) {
        console.log(json ? JSON.stringify(encodeRule(rule)) : `#${rule.id}  [${rule.scope}]  ${rule.text.split("\n")[0]}`)
      }
      if (!json && rules.length === 0) console.log("no rules yet")
      return
    }
    default:
      return yield* Effect.die(usage)
  }
})

const layer = Owner.cli({ vb: [process.execPath, "--no-env-file", join(repoRoot, "scripts", "vb.ts")], owner: process.env.OWNER || "pruett" })
const exit = await Effect.runPromiseExit(program.pipe(Effect.provide(layer)))
if (Exit.isFailure(exit)) {
  const defect = Cause.squash(exit.cause)
  console.error(defect === usage ? usage : Cause.pretty(exit.cause))
  process.exit(defect === usage ? 2 : 1)
}
