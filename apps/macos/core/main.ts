import { Effect, Logger } from "effect"
import { Demo, Program } from "@agent-board/ui-runtime"
import * as PipeHost from "./PipeHost.ts"

/**
 * The sidecar shell (contract D on the Mac). The first stdin line is the UiConfig the app read from
 * ~/.config/agent-board/config.json; it never arrives as an argument or an environment variable.
 * stdout carries only contract E, so every log goes to stderr.
 */
interface UiConfig {
  readonly boardUrl: string
  readonly token: string
  readonly machine: string
  readonly projects: ReadonlyArray<string>
}

const input = PipeHost.lines(Bun.stdin.stream())
const first = await input.next()
if (first.done) process.exit(0)
const config = JSON.parse(first.value) as { t: "config" } & UiConfig
if (config.t !== "config") throw new Error(`agent-board-core: expected a config line, got "${config.t}"`)

const rest: AsyncIterable<string> = { [Symbol.asyncIterator]: () => input }
const write = (line: string) => void process.stdout.write(`${line}\n`)

const main = Effect.gen(function*() {
  const pipe = yield* PipeHost.make(rest, write)
  yield* pipe.title("Agent Board — Demo")
  // SWITCH TO SHELL: replace the next line with
  //   const app = Program.run(Shell, pipe.host).pipe(Effect.provide(appLayer(config)))  // from @agent-board/ui-app
  const app = Program.run(Demo, pipe.host)
  yield* Effect.raceFirst(app, pipe.stopped)
}).pipe(Effect.scoped, Effect.provide(Logger.layer([Logger.withConsoleError(Logger.formatSimple)])))

Effect.runFork(main).addObserver(() => process.exit(0))
