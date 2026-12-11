/**
 * The texts the CLI ships: its manual for agents and its version. Imported as text and JSON, so the
 * compiled binary carries them and needs no repo files. The prompt texts are in the machine's
 * config.toml (template.ts writes them there).
 */
import manualText from "../manual.md" with { type: "text" }
import pkg from "../package.json" with { type: "json" }

/** What `--skill` prints and the top of every prompt. */
export const manual: string = manualText

/** The CLI's version. */
export const version: string = pkg.version
