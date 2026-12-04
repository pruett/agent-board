/**
 * The repo's layout rules, checked instead of written down: where VB may be imported, that the
 * protocol stays browser-safe, and that `repos/` is a read-only reference pinned to what we run.
 */
import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"

const root = join(import.meta.dir, "..")
const read = (p: string) => readFileSync(join(root, p), "utf8")

const sources = (dir: string): Array<string> => {
  const out: Array<string> = []
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      if (name === "node_modules" || name.startsWith(".")) continue
      const p = join(d, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (/\.(ts|tsx|mts)$/.test(name)) out.push(relative(root, p))
    }
  }
  if (existsSync(join(root, dir))) walk(join(root, dir))
  return out
}

/** Every module specifier a file imports or re-exports. */
const imports = (file: string) =>
  [...read(file).matchAll(
    /(?:import|export)[^"'`;]*?from\s*["']([^"']+)["']|import\s*\(?\s*["']([^"']+)["']/g,
  )].map((m) => m[1] ?? m[2]!)

const agentPackages = readdirSync(join(root, "packages"))
  .filter((p) => p === "protocol" || p === "runner" || p === "cli" || p.startsWith("host-"))
  .map((p) => `packages/${p}/src`)

describe("VB seam", () => {
  test("in the protocol, runner, cli and hosts, only packages/protocol/src/Board.ts imports VB", () => {
    const offenders = agentPackages.flatMap(sources).filter((f) =>
      f !== "packages/protocol/src/Board.ts" &&
      imports(f).some((s) => s.startsWith("@vercel/board") || s.startsWith("experimental-a2"))
    )
    expect(offenders).toEqual([])
  })
})

describe("protocol is browser-safe", () => {
  test("packages/protocol/src imports no node: or bun modules and touches no process or Bun globals", () => {
    const offenders = sources("packages/protocol/src").filter((f) =>
      imports(f).some((s) => s.startsWith("node:") || s === "bun" || s.startsWith("bun:")) ||
      /\b(process|Bun)\.\w/.test(read(f).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""))
    )
    expect(offenders).toEqual([])
  })
})

describe("repos/ is a read-only reference", () => {
  test("no code outside repos/ imports from it", () => {
    const dirs = ["packages", "adapters", "worker", "apps", "scripts", "test"]
    const offenders = dirs.flatMap(sources).filter((f) => imports(f).some((s) => /(^|\/)repos\//.test(s)))
    expect(offenders).toEqual([])
  })

  test("repos/effect is pinned to the effect version in package.json", () => {
    const want = JSON.parse(read("package.json")).dependencies.effect
    const have = JSON.parse(read("repos/effect/packages/effect/package.json")).version
    // Bump both together: git subtree pull --prefix=repos/effect https://github.com/Effect-TS/effect.git effect@<version> --squash
    expect(have, `move repos/effect to effect@${want} with git subtree pull (see comment)`).toBe(want)
  })

  test("repos/ has no local edits", () => {
    const dirty = execFileSync("git", ["status", "--porcelain", "--", "repos"], { cwd: root, encoding: "utf8" })
    expect(dirty.trim()).toBe("")
  })
})

describe("running from source", () => {
  test("`bun run agent-board` and the CLI build never read the repo's .env", () => {
    const scripts = JSON.parse(read("package.json")).scripts
    expect(scripts["agent-board"]).toContain("--no-env-file")
    expect(scripts["build:cli"]).toContain("--no-compile-autoload-dotenv")
  })
})
