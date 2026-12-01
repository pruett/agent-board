/** A fake `HerdrCommands`: records every argv and answers from a handler. */
import { Effect, Layer } from "effect"
import { HerdrCommands, type CommandResult } from "@agent-board/host-herdr"

export const ok = (json: unknown): CommandResult => ({ exitCode: 0, stdout: JSON.stringify(json), stderr: "" })
export const notFound = (address: string): CommandResult => ({
  exitCode: 3,
  stdout: JSON.stringify({ error: { kind: "not_found", message: `no terminal "${address}"`, hint: "see `hc ls --all`" } }),
  stderr: "",
})

export const fakeHerdr = (answer: (argv: ReadonlyArray<string>) => CommandResult) => {
  const calls: Array<ReadonlyArray<string>> = []
  const layer = Layer.succeed(
    HerdrCommands,
    HerdrCommands.of({
      run: (argv) =>
        Effect.sync(() => {
          calls.push(argv)
          return answer(argv)
        }),
    }),
  )
  return { calls, layer }
}
