/**
 * Build the bot-facing `agent-board` for every platform a bot runs on, as a GitHub release carries it:
 *
 *   dist/release/agent-board-<os>-<arch>.gz   the compiled CLI (bun build --compile), gzipped
 *   dist/release/SHA256SUMS                    sha256 of each .gz, as `shasum -a 256 -c` reads it
 *   dist/release/install.sh                    the installer (scripts/install.sh, as it is)
 *
 * The release workflow (.github/workflows/release.yml) runs this on a v* tag; the lead can run it
 * by hand and attach dist/release/* when Actions is unavailable:
 *
 *   bun --no-env-file scripts/release.ts [--tag v0.1.0] [--target darwin-arm64 ...] [--out dir]
 *
 * --tag must be `v<version>` of packages/cli/package.json (what `agent-board --version` prints), so a
 * release never ships a binary that names another version. The binary never reads a .env or
 * bunfig.toml where it runs.
 */
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { gzipSync } from "node:zlib"
import pkg from "../packages/cli/package.json" with { type: "json" }

/** The platforms a bot runs on: `<os>-<arch>`, as install.sh names them from `uname`. */
export const targets = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"] as const
export type Target = (typeof targets)[number]

const root = resolve(import.meta.dir, "..")
const entry = join(root, "packages/cli/src/main.ts")

/** The asset name for a target. */
export const assetName = (target: Target) => `agent-board-${target}.gz`

/** Compile the CLI for one target into `dir`; the gzipped binary's path. */
const build = async (target: Target, dir: string): Promise<string> => {
  const binary = join(dir, `agent-board-${target}`)
  const proc = Bun.spawn(
    [
      process.execPath, "build", "--compile", "--minify",
      "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
      `--target=bun-${target}`, entry, "--outfile", binary,
    ],
    { cwd: root, stdout: "pipe", stderr: "pipe", env: { ...process.env } },
  )
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  if (code !== 0) throw new Error(`bun build --target=bun-${target} failed (exit ${code}):\n${out}${err}`)
  const gz = join(dir, assetName(target))
  writeFileSync(gz, gzipSync(readFileSync(binary), { level: 9 }))
  rmSync(binary)
  return gz
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex")

/** Build `targets` into `out` (emptied first): the .gz files, SHA256SUMS and install.sh. */
export const release = async (options: { readonly out: string; readonly targets: ReadonlyArray<Target>; readonly log?: (line: string) => void }) => {
  const log = options.log ?? ((line: string) => console.error(line))
  rmSync(options.out, { recursive: true, force: true })
  mkdirSync(options.out, { recursive: true })
  const files: Array<string> = []
  for (const target of options.targets) {
    const started = Date.now()
    const gz = await build(target, options.out)
    log(`built ${basename(gz)} (${(readFileSync(gz).length / 1e6).toFixed(1)} MB) in ${((Date.now() - started) / 1000).toFixed(1)}s`)
    files.push(gz)
  }
  const sums = files.map((f) => `${sha256(f)}  ${basename(f)}\n`).join("")
  writeFileSync(join(options.out, "SHA256SUMS"), sums)
  copyFileSync(join(root, "scripts/install.sh"), join(options.out, "install.sh"))
  return { files: [...files, join(options.out, "SHA256SUMS"), join(options.out, "install.sh")], sums }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      tag: { type: "string" },
      target: { type: "string", multiple: true },
      out: { type: "string", default: join(root, "dist/release") },
    },
  })
  if (values.tag !== undefined && values.tag !== `v${pkg.version}`) {
    console.error(
      `release: tag ${values.tag} is not v${pkg.version}, the version in packages/cli/package.json (what --version prints).\n` +
        `fix: set "version" there to ${values.tag.replace(/^v/, "")}, commit, and tag that commit.`,
    )
    process.exit(2)
  }
  const chosen = (values.target ?? [...targets]) as Array<Target>
  const unknown = chosen.filter((t) => !targets.includes(t))
  if (unknown.length > 0) {
    console.error(`release: unknown target ${unknown.join(", ")}; one of ${targets.join(", ")}`)
    process.exit(2)
  }
  const { files, sums } = await release({ out: resolve(values.out!), targets: chosen })
  process.stdout.write(sums)
  console.error(`wrote ${files.length} files to ${resolve(values.out!)}`)
}
