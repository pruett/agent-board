/**
 * `bun run agent-board …`: the boards on our Worker.
 *   new <name>     make a board; its URL is BOARD_HOST/b/<name>/api/board
 *   list [boards]  every board, its age and URL; `*` marks the one AGENT_BOARD picks
 * Both use OPS_TOKEN (the Worker's `/_ops/` secret). Every board takes the same BOARD_TOKEN.
 * Point `vb`, `agent` and `owner` at a board with AGENT_BOARD=<name> in `.env` or the environment.
 * Settings: `.env` (see ./env.ts).
 */
import { DEFAULT_BOARD } from "../hosts/cloudflare/src/boards.ts"
import "./env.ts"

type Board = { name: string; createdAt: string; url: string }
const usage = "usage: bun run agent-board new <name> | list"
const [command = "", ...rest] = process.argv.slice(2)

const fail = (message: string): never => {
  console.error(message)
  process.exit(1)
}

const token = process.env.OPS_TOKEN || fail("OPS_TOKEN is not set: put the Worker's /_ops/ secret in .env (see README, Boards)")
const endpoint = new URL("/_ops/boards", process.env.BOARD_HOST).toString()

async function call(init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(endpoint, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } })
  const body = await response.json().catch(() => ({})) as { error?: string }
  if (response.status === 404 && body.error === "no such operation")
    fail(`${endpoint}: 404. Either OPS_TOKEN isn't set on the Worker, or the Worker predates boards (deploy it)`)
  if (!response.ok) fail(`${endpoint}: ${response.status} ${body.error ?? ""}`.trim())
  return body
}

if (command === "new") {
  const name = rest[0] ?? fail(usage)
  const board = await call({ method: "POST", body: JSON.stringify({ name }) }) as Board
  console.log(`made ${board.name}: ${board.url}`)
  console.log(`use it: AGENT_BOARD=${board.name} bun run vb whoami   (or put AGENT_BOARD=${board.name} in .env)`)
} else if (command === "list" && (rest.length === 0 || (rest.length === 1 && rest[0] === "boards"))) {
  const { boards } = await call() as { boards: Board[] }
  const current = process.env.AGENT_BOARD ?? DEFAULT_BOARD
  const width = Math.max(...boards.map((b) => b.name.length))
  for (const b of boards)
    console.log(`${b.name === current ? "*" : " "} ${b.name.padEnd(width)}  ${b.createdAt.slice(0, 10)}  ${b.url}`)
} else fail(usage)
