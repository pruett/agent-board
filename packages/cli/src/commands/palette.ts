/**
 * `palette`: every agent-board command as data, for the Rex plugin
 * (packages/host-rex/rex/init.lua), which turns each into a command-palette action that asks for its
 * arguments with Rex's own picker and runs it in a new tab. Unlisted: plumbing, like `needs-you`.
 */
import { Effect, Option } from "effect"
import { Command, Param, Primitive } from "effect/cli"
import { printJson } from "../io.ts"

/** One argument or flag: what the plugin asks for, and how. */
export interface PaletteParam {
  readonly name: string
  /** string, integer, number, boolean, choice, file, ... */
  readonly type: string
  readonly description?: string
  readonly required: boolean
  /** Takes several values: an argument's are separate words, a flag repeats once per value. */
  readonly variadic?: boolean
  readonly choices?: ReadonlyArray<string>
}

/** One runnable command: `path` is the words after `agent-board`. */
export interface PaletteCommand {
  readonly path: ReadonlyArray<string>
  readonly description: string
  readonly args: ReadonlyArray<PaletteParam>
  readonly flags: ReadonlyArray<PaletteParam>
}

/**
 * Left out: `needs-you`, `palette` and `hook` are plumbing (raw JSON, or for agent sessions), and the plugin's own
 * "Open Map" action covers `map`, focusing the HQ map instead of opening a second one.
 */
const skip = new Set(["needs-you", "palette", "map", "hook"])

/**
 * What effect/cli's own help reads to list a command's params. These are marked internal (not in its
 * .d.ts), so they are typed here; test/cli-palette.test.ts fails if an effect upgrade moves them.
 */
interface Single {
  readonly name: string
  readonly description: Option.Option<string>
  readonly primitiveType: Primitive.Primitive<unknown>
  readonly typeName?: string | undefined
  readonly hidden: boolean
}
const internals = {
  params: (command: Command.Command.Any) =>
    (command as unknown as { readonly config: { readonly arguments: ReadonlyArray<Param.Any>; readonly flags: ReadonlyArray<Param.Any> } }).config,
  singles: (Param as unknown as { extractSingleParams: (p: Param.Any) => ReadonlyArray<Single> }).extractSingleParams,
  meta: (Param as unknown as { getParamMetadata: (p: Param.Any) => { readonly isRequired: boolean; readonly isVariadic: boolean } }).getParamMetadata,
  choices: (Primitive as unknown as { getChoiceKeys: (p: Primitive.Primitive<unknown>) => ReadonlyArray<string> | undefined }).getChoiceKeys,
}

const describe = (param: Param.Any): ReadonlyArray<PaletteParam> => {
  const meta = internals.meta(param)
  return internals.singles(param).filter((s) => !s.hidden).map((s) => {
    const type = s.typeName ?? Primitive.getTypeName(s.primitiveType)
    const choices = internals.choices(s.primitiveType)
    return {
      name: s.name,
      type,
      ...(Option.isSome(s.description) ? { description: s.description.value } : {}),
      // A boolean flag is never required; nor is a repeatable one that may appear 0 times (`assign --after`).
      required: type !== "boolean" && meta.isRequired,
      ...(meta.isVariadic ? { variadic: true } : {}),
      ...(choices !== undefined && choices.length > 0 ? { choices } : {}),
    }
  })
}

/** Every listed leaf command under `root`, in help order. */
export const paletteCommands = (root: Command.Command.Any): ReadonlyArray<PaletteCommand> => {
  const out: Array<PaletteCommand> = []
  const walk = (command: Command.Command.Any, path: ReadonlyArray<string>) => {
    const children = command.subcommands.flatMap((g) => g.commands).filter((c) => !c.unlisted)
    if (children.length === 0) {
      if (path.length === 0 || skip.has(path[0]!)) return
      const { arguments: args, flags } = internals.params(command)
      out.push({
        path,
        description: command.shortDescription ?? command.description ?? "",
        args: args.flatMap(describe),
        flags: flags.flatMap(describe),
      })
      return
    }
    for (const child of children) walk(child, [...path, child.name])
  }
  walk(root, [])
  return out
}

/**
 * The command. It reads the root from main.ts when it runs (main.ts lists this command under that
 * root), and its type is spelled out so the root's type doesn't depend on itself.
 */
export const palette: Command.Command<"palette", {}, {}, never, never> = Command.make("palette", {}, () =>
  Effect.promise(() => import("../main.ts")).pipe(Effect.flatMap(({ agentBoard }) => printJson(paletteCommands(agentBoard))))).pipe(
    Command.withDescription("Every command, its arguments and flags, as JSON for the Rex plugin's command palette"),
    Command.unlisted,
  )
