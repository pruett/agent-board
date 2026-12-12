/** Embedded skill manual (single source of truth with `skill/SKILL.md`) and version. */
import skill from "../../../skill/SKILL.md" with { type: "text" }
import pkg from "../package.json" with { type: "json" }

export const skillDoc: string = skill
const commit = process.env.AGENT_BOARD_COMMIT
export const version: string = commit ? `${pkg.version} (${commit})` : pkg.version
