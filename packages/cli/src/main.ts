#!/usr/bin/env bun
/**
 * The agent-board command: arguments in, protocol call, print. Every verb is a subcommand; `runner`
 * runs this machine's runner; `--skill` prints the manual for agents.
 */
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Cause, Console, Effect, Option } from "effect"
import { CliError, Command, Flag, GlobalFlag } from "effect/cli"
import { manual, version } from "./assets.ts"
import { contextCommands } from "./commands/context.ts"
import { machineCommands } from "./commands/machine.ts"
import { readCommands } from "./commands/read.ts"
import { talkCommands } from "./commands/talk.ts"

/** `--skill`: print the manual and stop. */
const Skill = GlobalFlag.Action({
  flag: Flag.Boolean("skill").pipe(Flag.withDescription("Print the manual for agents"), Flag.withDefault(false)),
  run: (on) => (on ? Console.log(manual.trimEnd()) : Effect.void),
})

export const agentBoard = Command.make("agent-board").pipe(
  Command.withDescription("Agent Board: talk to the board as your role, read it, change context, run this machine's runner"),
  Command.withGlobalFlags([Skill]),
  Command.withSubcommands([...talkCommands, ...readCommands, ...contextCommands, ...machineCommands]),
)

/** The program for these arguments: a refusal prints its sentence and exits with its code. */
export const main = (args: ReadonlyArray<string>) =>
  Command.runWith(agentBoard, { version })(args).pipe(
    Effect.tapCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.void
      const error = Cause.findErrorOption(cause)
      if (Option.isNone(error)) return Console.error(`agent-board: unexpected failure\n${Cause.pretty(cause)}`)
      const e = error.value
      // Help and parse errors are already printed by the command line module.
      if (CliError.isCliError(e)) return Effect.void
      return Console.error(`agent-board: ${e.message}`)
    }),
  )

if (import.meta.main) {
  main(process.argv.slice(2)).pipe(
    Effect.provide(BunServices.layer),
    BunRuntime.runMain({ disableErrorReporting: true }),
  )
}
