/**
 * `bun run vb boards …`: the boards on our Worker, which Board's own `vb` doesn't know about.
 *   boards new <name>   make a board; its URL is BOARD_HOST/b/<name>/api/board
 *   boards list         every board, its age and URL; `*` marks the one this command would use
 * Both use OPS_TOKEN (the Worker's `/_ops/` secret). Every board takes the same BOARD_TOKEN.
 */
import { DEFAULT_BOARD } from "../hosts/cloudflare/src/boards.ts"

type Board = { name: string; createdAt: string; url: string }
export const boardsUsage = "usage: bun run vb boards new <name> | boards list"

const fail = (message: string): never => {
  console.error(message)
  process.exit(1)
}

async function call(init: RequestInit = {}): Promise<unknown> {
  const token = process.env.OPS_TOKEN || fail("OPS_TOKEN is not set: put the Worker's /_ops/ secret in .env (see README, Boards)")
  const endpoint = new URL("/_ops/boards", process.env.BOARD_HOST).toString()
  const response = await fetch(endpoint, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } })
  const body = await response.json().catch(() => ({})) as { error?: string }
  if (response.status === 404 && body.error === "no such operation")
    fail(`${endpoint}: 404. Either OPS_TOKEN isn't set on the Worker, or the Worker predates boards (deploy it)`)
  if (!response.ok) fail(`${endpoint}: ${response.status} ${body.error ?? ""}`.trim())
  return body
}

/** `args` follow `boards`. */
export async function boards(args: string[]): Promise<void> {
  const [command, ...rest] = args
  if (command === "new" && rest.length === 1) {
    const board = await call({ method: "POST", body: JSON.stringify({ name: rest[0] }) }) as Board
    console.log(`made ${board.name}: ${board.url}`)
    console.log(`use it: bun run vb --board ${board.name} whoami   (or AGENT_BOARD=${board.name} in .env)`)
  } else if (command === "list" && rest.length === 0) {
    const { boards } = await call() as { boards: Board[] }
    const current = process.env.AGENT_BOARD ?? DEFAULT_BOARD
    const width = Math.max(...boards.map((b) => b.name.length))
    for (const b of boards)
      console.log(`${b.name === current ? "*" : " "} ${b.name.padEnd(width)}  ${b.createdAt.slice(0, 10)}  ${b.url}`)
  } else fail(boardsUsage)
}
