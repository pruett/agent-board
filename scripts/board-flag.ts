/**
 * `--board <name>` or `--board=<name>`, anywhere after the script path (argv[0] and argv[1]):
 * ours, so Board's CLI never sees it. Pure: returns the argv without the flag and the board named
 * last (a later --board wins), or an error when a --board has no name.
 */
export const takeBoardFlag = (argv: readonly string[]): { argv: string[]; board?: string } | { error: string } => {
  const rest = [...argv]
  let board: string | undefined
  for (let i = 2; i < rest.length; i++) {
    const arg = rest[i]!
    if (arg !== "--board" && !arg.startsWith("--board=")) continue
    const name = arg === "--board" ? rest[i + 1] : arg.slice("--board=".length)
    if (!name) return { error: "--board needs a name" }
    board = name
    rest.splice(i, arg === "--board" ? 2 : 1)
    i--
  }
  return board === undefined ? { argv: rest } : { argv: rest, board }
}
