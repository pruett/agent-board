#!/usr/bin/env bun
/**
 * The `agent-board` CLI: thin command surface over the 5-phase SDLC protocol,
 * working identically in direct mode (board) and remote mode (gateway).
 */
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Cause, Console, Effect, Option } from "effect"
import { CliError, CliOutput, Command, Flag, GlobalFlag } from "effect/cli"
import { skillDoc, version } from "./assets.ts"
import { adminCommands } from "./commands/admin.ts"
import { planCommands } from "./commands/plan.ts"
import { skillCmd } from "./commands/skill.ts"
import { workCommands } from "./commands/work.ts"
import { errorJson } from "./errors.ts"

const Skill = GlobalFlag.Action({
  flag: Flag.Boolean("skill").pipe(Flag.withDescription("Print the Agent Board skill for coding agents"), Flag.withDefault(false)),
  run: (on) => (on ? Console.log(skillDoc.trimEnd()) : Effect.void),
})

export const agentBoard = Command.make("agent-board").pipe(
  Command.withDescription("Agent Board: thin 5-phase SDLC protocol, CLI, server, and cloud gateway over Vercel Board"),
  Command.withGlobalFlags([Skill]),
  Command.withSubcommands([...workCommands, ...planCommands, ...adminCommands, skillCmd]),
)

const wantsJson = (args: ReadonlyArray<string>): boolean => {
  const end = args.indexOf("--")
  return (end === -1 ? args : args.slice(0, end)).includes("--json")
}

const jsonPresenter = CliOutput.layerPresenter({
  present: (event) =>
    event._tag === "InvalidInvocation"
      ? Console.error(errorJson("Usage", event.errors.map((e) => e.message).join("; ")))
      : CliOutput.defaultPresenter.present(event),
})

export const main = (args: ReadonlyArray<string>) => {
  const json = wantsJson(args)
  return Command.runWith(agentBoard, { version })(args).pipe(
    Effect.tapCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.void
      const error = Cause.findErrorOption(cause)
      if (Option.isNone(error)) {
        return Console.error(
          json ? errorJson("Unexpected", Cause.pretty(cause)) : `agent-board: unexpected failure\n${Cause.pretty(cause)}`,
        )
      }
      const e = error.value
      if (CliError.isCliError(e)) return Effect.void
      if (json) return Console.error(errorJson(e._tag === "Cli.Refused" ? e.reason ?? "Refused" : e._tag, e.message))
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
