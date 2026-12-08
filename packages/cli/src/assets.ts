/**
 * The texts the CLI ships: its manual for agents, and the built-in prompt texts (the template, the
 * role prompts and the rest) from `config.defaults.toml`'s `prompt`. Imported as text, TOML and JSON, so
 * the compiled binary carries them and needs no repo files.
 */
import { Result, Schema } from "effect"
import type { Role } from "@agent-board/protocol"
import { AgentsFile, promptTexts, type PromptTexts } from "@agent-board/runner"
import defaults from "../config.defaults.toml" with { type: "toml" }
import manualText from "../manual.md" with { type: "text" }
import pkg from "../package.json" with { type: "json" }

/** What `--skill` prints and the top of every prompt. */
export const manual: string = manualText

/** The built-in prompt texts, before a machine's config.toml overrides any of them. */
export const builtInTexts: PromptTexts = Result.getOrThrow(promptTexts(Schema.decodeUnknownSync(AgentsFile)(defaults)))

/** The built-in role descriptions; the board's own, when set, replace them. */
export const builtInRoles: Readonly<Record<Exclude<Role, "owner">, string>> = builtInTexts.roles

/** The built-in description for a role; the owner has none. */
export const builtInRole = (role: Role): string | undefined => (role === "owner" ? undefined : builtInRoles[role])

/** The CLI's version. */
export const version: string = pkg.version
