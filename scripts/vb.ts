/**
 * `bun run vb …`: Board's own CLI, pointed at our board from any folder or machine.
 * Settings come from the environment or `.env` (see ./env.ts). Ours on top of Board's:
 *   --board <name>        run the command on that board (else AGENT_BOARD, else the default `board`)
 *   boards new|list       make and list boards (./boards.ts); Board's `vb` has no `boards`
 */
import { join } from "node:path"
import { boards, boardsUsage } from "./boards.ts"
import { repoRoot, useBoard } from "./env.ts"

// --board <name> or --board=<name>, anywhere: ours, so Board's CLI never sees it.
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i]!
  if (arg !== "--board" && !arg.startsWith("--board=")) continue
  const name = arg === "--board" ? process.argv[i + 1] : arg.slice("--board=".length)
  if (!name) { console.error("--board needs a name: " + boardsUsage); process.exit(1) }
  useBoard(name)
  process.argv.splice(i, arg === "--board" ? 2 : 1)
  i--
}

if (process.argv[2] === "boards") {
  await boards(process.argv.slice(3))
  process.exit(0)
}

// Each token gets its own claim store: the CLI keeps claims under XDG_CONFIG_HOME/board/claims,
// keyed by board, task and profile only, so two tokens sharing it would mix their claims.
const token = process.env.BOARD_TOKEN
if (token && !process.env.XDG_CONFIG_HOME) {
  const key = new Bun.CryptoHasher("sha256").update(token).digest("hex").slice(0, 12)
  process.env.XDG_CONFIG_HOME = join(repoRoot, ".board", `token-${key}`)
}

// An agent launched for a role with metadata gets AGENT_LABELS (JSON): add them as labels to each
// post, reply and task it creates, unless it set that key itself.
const labels = process.env.AGENT_LABELS
if (labels) {
  const args = process.argv.slice(2)
  const words = args.filter((a) => !a.startsWith("-"))
  const creates = words[0] === "post" || words[0] === "reply" || (words[0] === "tasks" && words[1] === "create")
  if (creates) {
    const given = new Set(args.flatMap((a, i) => (args[i - 1] === "--label" ? [a.split("=")[0]] : [])))
    for (const [key, value] of Object.entries(JSON.parse(labels) as Record<string, string>)) {
      if (!given.has(key)) process.argv.push("--label", `${key}=${value}`)
    }
  }
}

await import("../node_modules/@vercel/board/dist/cli.mjs")
