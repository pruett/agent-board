import { Effect, Logger } from "effect"
import { Program } from "@agent-board/ui-runtime"
import { appLayer, Shell } from "@agent-board/ui-app"
import * as PipeHost from "./PipeHost.ts"

/**
 * The sidecar shell (contract D on the Mac): Shell from ui-app, drawn through PipeHost. The first stdin
 * line is the UiConfig the app read from ~/.config/agent-board/config.json; it never arrives as an
 * argument or an environment variable. stdout carries only contract E, so every log goes to stderr,
 * and no log line ever holds the config line or the token.
 */
const input = PipeHost.lines(Bun.stdin.stream())
const config = await PipeHost.readConfig(input)
const rest: AsyncIterable<string> = { [Symbol.asyncIterator]: () => input }
const write = (line: string) => void process.stdout.write(`${line}\n`)

const main = Effect.gen(function*() {
  const pipe = yield* PipeHost.make(rest, write)
  yield* pipe.title("Agent Board")
  const app = Program.run(Shell, pipe.host).pipe(Effect.provide(appLayer(config)))
  yield* Effect.raceFirst(app, pipe.stopped)
}).pipe(Effect.scoped, Effect.provide(Logger.layer([Logger.withConsoleError(Logger.formatSimple)])))

Effect.runFork(main).addObserver(() => process.exit(0))
