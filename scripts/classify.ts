/**
 * `bun run classify "<post>" [--project <name>=<what it is>]…`: classifies one owner post with Jev
 * and prints the request sent, Jev's answers and the labels the orchestrator would read. For trying the questions
 * on real posts. Needs TYPESAFE_API_KEY (environment or `.env`).
 */
import { Cause, Effect, Exit } from "effect"
import { Classifier, request, toLabels } from "@board/messages"
import "./env.ts"

const args = process.argv.slice(2)
const projects: Record<string, string> = {}
let text: string | undefined
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!
  if (arg === "--project") {
    const [name = "", ...rest] = (args[++i] ?? "").split("=")
    projects[name] = rest.join("=") || name
  } else text ??= arg
}
if (text === undefined || Object.keys(projects).some((name) => name === "")) {
  console.error(`usage: bun run classify "<post>" [--project <name>=<what it is>]…`)
  process.exit(2)
}

const post = { text, projects }
console.log("request", JSON.stringify(request(post), null, 2))
const exit = await Effect.runPromiseExit(
  Effect.gen(function*() {
    return yield* (yield* Classifier).classify(post)
  }).pipe(Effect.provide(Classifier.layer)),
)
if (Exit.isFailure(exit)) {
  console.error(Cause.pretty(exit.cause))
  process.exit(1)
}
console.log("answers", JSON.stringify(exit.value.answers, null, 2))
console.log("labels", Object.entries(toLabels(exit.value.message)).map(([k, v]) => `${k}=${v}`).join(" "))
