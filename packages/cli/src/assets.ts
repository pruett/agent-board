/**
 * The texts the CLI ships: its manual for agents and the starting role descriptions. Imported as
 * text, so the compiled binary carries them and needs no repo files.
 */
import type { Role } from "@agent-board/protocol"
import manualText from "../manual.md" with { type: "text" }
import implementer from "../roles/implementer.md" with { type: "text" }
import lead from "../roles/lead.md" with { type: "text" }
import orchestrator from "../roles/orchestrator.md" with { type: "text" }
import researcher from "../roles/researcher.md" with { type: "text" }
import reviewer from "../roles/reviewer.md" with { type: "text" }
import pkg from "../package.json" with { type: "json" }

/** What `--skill` prints and the top of every prompt. */
export const manual: string = manualText

/** The built-in role descriptions; the board's own, when set, replace them. */
export const builtInRoles: Readonly<Record<Exclude<Role, "owner">, string>> = {
  orchestrator,
  lead,
  implementer,
  reviewer,
  researcher,
}

/** The built-in description for a role; the owner has none. */
export const builtInRole = (role: Role): string | undefined => (role === "owner" ? undefined : builtInRoles[role])

/** The CLI's version. */
export const version: string = pkg.version
