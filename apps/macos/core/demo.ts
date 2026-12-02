import { Effect, Logger } from "effect"
import { Demo, Program } from "@agent-board/ui-runtime"
import * as PipeHost from "./PipeHost.ts"

/**
 * The runtime's Demo through PipeHost, for test/macos-host.check.test.ts: the same wire as main.ts with
 * no board behind it, so the Swift side (fields, caret, driver) can be checked on its own.
 */
const input = PipeHost.lines(Bun.stdin.stream())
await PipeHost.readConfig(input)
const rest: AsyncIterable<string> = { [Symbol.asyncIterator]: () => input }
const write = (line: string) => void process.stdout.write(`${line}\n`)

const main = Effect.gen(function*() {
  const pipe = yield* PipeHost.make(rest, write)
  yield* pipe.title("Agent Board — Demo")
  yield* Effect.raceFirst(Program.run(Demo, pipe.host), pipe.stopped)
}).pipe(Effect.scoped, Effect.provide(Logger.layer([Logger.withConsoleError(Logger.formatSimple)])))

Effect.runFork(main).addObserver(() => process.exit(0))
