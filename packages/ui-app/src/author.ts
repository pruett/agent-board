/** A message author as a person reads it: `token:agent:<role>-<machine>` as "role · machine", `token:user:<handle>` as the handle. */
import { roles } from "@agent-board/protocol"

export const authorName = (id: string): string => {
  if (id.startsWith("token:user:")) return id.slice("token:user:".length) || id
  if (id.startsWith("token:agent:")) {
    const rest = id.slice("token:agent:".length)
    // Roles hold no dash, so the first dash after a known role starts the machine name.
    const role = roles.find((r) => rest.startsWith(`${r}-`) && rest.length > r.length + 1)
    if (role !== undefined) return `${role} · ${rest.slice(role.length + 1)}`
  }
  return id
}
