/**
 * The texts the CLI ships: its manual for agents and its version. Imported as text and JSON, so the
 * compiled binary carries them and needs no repo files. The prompt texts are in the machine's
 * config.toml (template.ts writes them there).
 */
import manualText from "../manual.md" with { type: "text" }
import pkg from "../package.json" with { type: "json" }

/** What `--skill` prints and the top of every prompt. */
export const manual: string = manualText

/** The commit a binary was built from; `bun run install:cli` defines it (`--define`). */
declare const AGENT_BOARD_COMMIT: string | undefined

/** The CLI's version, with the commit it was built from when the build named one: `0.1.0 (28f4ccd)`. */
export const version: string = typeof AGENT_BOARD_COMMIT === "string" ? `${pkg.version} (${AGENT_BOARD_COMMIT})` : pkg.version
