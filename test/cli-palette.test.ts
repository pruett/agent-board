/**
 * `agent-board palette`: the commands the Rex plugin (packages/host-rex/rex/init.lua) turns into
 * command-palette actions, each with what the plugin asks for.
 */
import { expect, test } from "bun:test"
import { agentBoard } from "../packages/cli/src/main.ts"
import { type PaletteCommand, paletteCommands } from "../packages/cli/src/commands/palette.ts"
import { cleanEnv, runCli, tempDir } from "./support/cli-board.ts"

const byPath = (commands: ReadonlyArray<PaletteCommand>, path: string) => commands.find((c) => c.path.join(" ") === path)

test("every listed leaf command but the plugin's own plumbing, nested ones by their full path", () => {
  const commands = paletteCommands(agentBoard)
  const paths = commands.map((c) => c.path.join(" "))
  expect(paths).toContain("request")
  expect(paths).toContain("project new")
  expect(paths).toContain("board serve")
  expect(paths).not.toContain("project") // a group, not a command
  expect(paths).not.toContain("needs-you")
  expect(paths).not.toContain("palette")
  expect(paths).not.toContain("map") // the plugin's Open Map covers it
  expect(new Set(paths).size).toBe(paths.length)
})

test("arguments and flags carry what a prompt needs: required, choices, repeatable", () => {
  const commands = paletteCommands(agentBoard)
  const assign = byPath(commands, "assign")!
  expect(assign.args[0]).toMatchObject({ name: "role", type: "choice", required: true })
  expect(assign.args[0]!.choices).toContain("lead")
  expect(assign.args[1]).toMatchObject({ name: "brief", required: false })
  // Repeatable and may be left out: not required, though effect/cli's help marks it so.
  expect(assign.flags.find((f) => f.name === "after")).toMatchObject({ required: false, variadic: true })
  expect(byPath(commands, "init")!.flags.find((f) => f.name === "url")).toMatchObject({ required: true })
  expect(byPath(commands, "init")!.flags.find((f) => f.name === "force")).toMatchObject({ type: "boolean", required: false })
  expect(byPath(commands, "up")!.flags.find((f) => f.name === "host")!.choices).toEqual(["herdr", "rex"])
})

test("the command prints them as JSON and is left out of help", async () => {
  const dir = tempDir("ab-palette")
  const r = await runCli(["palette"], { env: cleanEnv(), cwd: dir })
  expect(r.code).toBe(0)
  expect(JSON.parse(r.stdout)).toEqual(JSON.parse(JSON.stringify(paletteCommands(agentBoard))))
  const help = await runCli(["--help"], { env: cleanEnv(), cwd: dir })
  expect(help.stdout).not.toMatch(/^\s+palette\s/m)
})
