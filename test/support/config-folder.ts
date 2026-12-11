/**
 * A machine's config folder for tests, as `agent-board config init` writes it: the template's
 * config.toml with a test's own keys first (the template fills in only what they lack, as
 * `config init --update` does), and the template's phase files.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Effect, Result } from "effect"
import type { PhaseSet } from "@agent-board/runner"
import { loadPhases } from "../../packages/cli/src/phases.ts"
import { platformLayer } from "../../packages/cli/src/settings.ts"
import { templateConfig, templateConfigText, templateFiles } from "../../packages/cli/src/template.ts"
import { addMissing, parseToml } from "../../packages/cli/src/toml.ts"

export { templateConfig, templateConfigText, templateFiles }

/** config.toml's text: `own` with the template's keys it lacks added. */
export const configText = (own: string = ""): string => {
  const done = addMissing(own, templateConfigText)
  if (done === undefined) throw new Error("addMissing could not complete the test's config.toml")
  return done.text
}

/**
 * Write `<xdg>/agent-board/`: config.toml from `own` (see configText) and each template phase file
 * the folder lacks. Returns the folder.
 */
export const seedConfig = (xdg: string, own: string = ""): string => {
  const dir = join(xdg, "agent-board")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "config.toml"), configText(own), { mode: 0o600 })
  for (const [file, text] of Object.entries(templateFiles)) {
    const path = join(dir, file)
    if (existsSync(path)) continue
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  return dir
}

/** The template's intents' meanings, as `meaningsOf` gives them. */
export const templateMeanings = Object.fromEntries(
  Object.entries(templateConfig.intents as Record<string, { meaning: string }>).map(([k, v]) => [k, v.meaning]),
) as Record<"question" | "work" | "change" | "rule" | "close" | "unclear", string>

/**
 * `xdg` with its config folder completed from the template, as `config init --update` would: a
 * config.toml there keeps every key it has. Returns `xdg`, to pass as XDG_CONFIG_HOME.
 */
export const completed = (xdg: string): string => {
  const path = join(xdg, "agent-board", "config.toml")
  seedConfig(xdg, existsSync(path) ? readFileSync(path, "utf8") : "")
  return xdg
}

/** The phases of the config folder under `xdg` (its XDG_CONFIG_HOME), as the CLI loads them. */
export const folderPhases = (xdg: string): Promise<PhaseSet> => {
  const path = join(xdg, "agent-board", "config.toml")
  const raw = Result.getOrThrow(parseToml(readFileSync(path, "utf8")))
  return Effect.runPromise(loadPhases(raw, path).pipe(Effect.provide(platformLayer)))
}
