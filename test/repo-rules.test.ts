/** Architectural guardrails: VB seam, browser-safe protocol, clean CLI env loading. */
import { describe, expect, test } from "bun:test"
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

const imports = (file: string) =>
  [...read(file).matchAll(/(?:import|export)[^"'`;]*?from\s*["']([^"']+)["']|import\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1] ?? m[2]!)

describe("architecture guardrails", () => {
  test("only packages/server imports @vercel/board directly", () => {
    const offenders = ["packages/protocol/src", "packages/gateway/src", "packages/cli/src"]
      .flatMap(sources)
      .filter((f) => imports(f).some((s) => s.startsWith("@vercel/board")))
    expect(offenders).toEqual([])
  })

  test("packages/protocol stays browser-safe (no node:/bun: imports or process/Bun globals)", () => {
    const offenders = sources("packages/protocol/src").filter(
      (f) =>
        imports(f).some((s) => s.startsWith("node:") || s === "bun" || s.startsWith("bun:")) ||
        /\b(process|Bun)\.\w/.test(read(f).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")),
    )
    expect(offenders).toEqual([])
  })

  test("CLI scripts never autoload repo .env", () => {
    const scripts = JSON.parse(read("package.json")).scripts
    expect(scripts["agent-board"]).toContain("--no-env-file")
    expect(scripts["build:cli"]).toContain("--no-compile-autoload-dotenv")
  })
})
