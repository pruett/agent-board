#!/usr/bin/env bun
/**
 * The agent-board command: arguments in, protocol call, print. Every verb is a subcommand; `runner`
 * runs this machine's runner; `--skill` prints the manual for agents.
 */
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Cause, Console, Effect, Option } from "effect"
import { CliError, CliOutput, Command, Flag, GlobalFlag } from "effect/cli"
import { manual, version } from "./assets.ts"
import { errorJson } from "./errors.ts"
import { contextCommands } from "./commands/context.ts"
import { machineCommands } from "./commands/machine.ts"
import { configCommands } from "./commands/config.ts"
import { promptCommands } from "./commands/prompt.ts"
import { boardCommand } from "./commands/board.ts"
import { tokenCommand } from "./commands/token.ts"
import { gatewayCommand } from "./commands/gateway.ts"
import { up } from "./commands/up.ts"
import { map, needsYou } from "./commands/map.ts"
import { question } from "./commands/question.ts"
import { palette } from "./commands/palette.ts"
import { readCommands } from "./commands/read.ts"
import { talkCommands } from "./commands/talk.ts"
import { worktree } from "./commands/worktree.ts"
import { skill } from "./commands/skill.ts"
import { approve, planCommand } from "./commands/approve.ts"
import { report } from "./commands/closing.ts"
import { guardRemote } from "./remote.ts"

/** `--skill`: print the manual and stop. */
const Skill = GlobalFlag.Action({
  flag: Flag.Boolean("skill").pipe(Flag.withDescription("Print the manual for agents"), Flag.withDefault(false)),
  run: (on) => (on ? Console.log(manual.trimEnd()) : Effect.void),
})

export const agentBoard = Command.make("agent-board").pipe(
  Command.withDescription("Agent Board: talk to the board as your role, read it, change context, run this machine's runner"),
  Command.withGlobalFlags([Skill]),
  Command.withSubcommands([...talkCommands, ...readCommands, ...contextCommands, ...configCommands, ...promptCommands, ...machineCommands, approve, planCommand, report, boardCommand, tokenCommand, gatewayCommand, up, map, needsYou, question, palette, worktree, skill]),
)

/** Whether these arguments ask for JSON: `--json` before any `--`. */
const wantsJson = (args: ReadonlyArray<string>): boolean => {
  const end = args.indexOf("--")
  return (end === -1 ? args : args.slice(0, end)).includes("--json")
}

/** With `--json`, a bad invocation is one JSON error object on stderr, and nothing on stdout. */
const jsonPresenter = CliOutput.layerPresenter({
  present: (event) =>
    event._tag === "InvalidInvocation"
      ? Console.error(errorJson("Usage", event.errors.map((e) => e.message).join("; ")))
      : CliOutput.defaultPresenter.present(event),
})

/**
 * The program for these arguments. A refusal prints its sentence on stderr (with `--json`, one
 * JSON object `{"error":{"tag","reason"}}`) and exits with its code.
 */
export const main = (args: ReadonlyArray<string>) => {
  const json = wantsJson(args)
  // In remote mode, a command that only works with the board on its own machine is refused first.
  return guardRemote(args).pipe(
    Effect.andThen(Command.runWith(agentBoard, { version })(args)),
    Effect.tapCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.void
      const error = Cause.findErrorOption(cause)
      if (Option.isNone(error)) {
        return Console.error(
          json ? errorJson("Unexpected", Cause.pretty(cause)) : `agent-board: unexpected failure\n${Cause.pretty(cause)}`,
        )
      }
      const e = error.value
      // Help and parse errors are already printed by the command line module (or the JSON presenter).
      if (CliError.isCliError(e)) return Effect.void
      if (json) return Console.error(errorJson(e._tag === "Refused" ? e.reason ?? "Refused" : e._tag, e.message))
      return Console.error(`agent-board: ${e.message}`)
    }),
    json ? Effect.provide(jsonPresenter) : (x) => x,
  )
}

if (import.meta.main) {
  main(process.argv.slice(2)).pipe(
    Effect.provide(BunServices.layer),
    BunRuntime.runMain({ disableErrorReporting: true }),
  )
}
