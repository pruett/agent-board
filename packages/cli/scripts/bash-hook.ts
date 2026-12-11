/**
 * The claude harness's hooks, as the template config.toml (packages/cli/template/config.toml)
 * carries them in `--settings`: the Bash hook is `packages/cli/hooks/bash-board.awk` (its comment
 * lines dropped) run by plain sh and awk, so it needs no agent-board on the session's PATH. Run this
 * after editing the awk file:
 *
 *   bun --no-env-file packages/cli/scripts/bash-hook.ts
 *
 * It rewrites the settings line in the template; test/config.test.ts (cli-hook) checks they agree.
 * `config init --update` never changes a machine's own `args`: replace them there by hand.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const cliDir = join(import.meta.dir, "..")
export const awkPath = join(cliDir, "hooks", "bash-board.awk")
export const defaultsPath = join(cliDir, "template", "config.toml")

export const askHook = "echo \"escalate with agent-board ask\" >&2; exit 2"
export const bashDenyReason = "talk to the board only with agent-board (ask, done, thread, ...), not vb or HTTP to the board"

/** The awk program without its comment lines and indentation; it must hold no single quote. */
export const awkProgram = (source: string): string => {
  const program = source.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#")).join("\n")
  if (program.includes("'")) throw new Error(`${awkPath}: a single quote outside a comment line cannot go in sh -c '...'`)
  return program
}

/**
 * The Bash hook: awk allows (exit 0) or denies; any other end (no awk, a crash, exit 3) denies, with
 * the reason on stderr and exit 2, which Claude Code treats as a deny.
 */
export const bashHook = (source: string): string =>
  `LC_ALL=C awk '${awkProgram(source)}' && exit 0; echo "${bashDenyReason}" >&2; exit 2`

/** The `--settings` JSON with both PreToolUse hooks. */
export const hookSettings = (source: string): string =>
  JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: "AskUserQuestion", hooks: [{ type: "command", command: askHook }] },
        { matcher: "Bash", hooks: [{ type: "command", command: bashHook(source) }] },
      ],
    },
  })

if (import.meta.main) {
  const settings = hookSettings(readFileSync(awkPath, "utf8"))
  if (settings.includes("'''")) throw new Error("the settings cannot hold ''' (a TOML literal string)")
  const toml = readFileSync(defaultsPath, "utf8")
  const line = /^  '''\{"hooks".*$/m
  if (!line.test(toml)) throw new Error(`${defaultsPath}: no '''{"hooks"... line to replace`)
  writeFileSync(defaultsPath, toml.replace(line, () => `  '''${settings}''',`))
  console.log(`wrote the hooks into ${defaultsPath}`)
}
