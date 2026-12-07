/** scripts/env.ts reads .env exactly as node:util parseEnv does, and the environment wins over the file. */
import { expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseEnv } from "node:util"

let serial = 0

const loadEnv = async (contents: string, initial: Record<string, string> = {}) => {
  const parsed = parseEnv(contents)
  const keys = [...new Set([...Object.keys(parsed), "BOARD_HOST", "BOARD_URL", "AGENT_BOARD"])]
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  const directory = mkdtempSync(join(tmpdir(), "scripts-env-compat-"))
  const fixture = join(directory, ".env")
  writeFileSync(fixture, contents)
  const file = Bun.file(fixture)
  const read = spyOn(Bun, "file").mockReturnValue(file)
  try {
    for (const key of keys) delete process.env[key]
    Object.assign(process.env, initial)
    await import(`../scripts/env.ts?compat=${serial++}`)
    return Object.fromEntries(Object.keys(parsed).map((key) => [key, process.env[key]]))
  } finally {
    read.mockRestore()
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    rmSync(directory, { recursive: true, force: true })
  }
}

test("existing environment wins, with ordinary quotes, comments, export and empty values", async () => {
  const contents = [
    "ENV_COMPAT_PRECEDENCE=from-file",
    "export ENV_COMPAT_QUOTED='a # b' # comment",
    'ENV_COMPAT_NEWLINES="a\\nb"',
    String.raw`ENV_COMPAT_CARRIAGE="a\rb"`,
    String.raw`ENV_COMPAT_ESCAPE="a\"b"`,
    'ENV_COMPAT_CRLF="a\r\nb"',
    "ENV_COMPAT_EMPTY=",
    "ENV_COMPAT_01=leading-zero",
    "ENV_COMPAT_VALUE=base",
    "ENV_COMPAT_VALUE_0=child",
  ].join("\n")
  expect(await loadEnv(contents, { ENV_COMPAT_PRECEDENCE: "from-environment" })).toEqual({
    ...parseEnv(contents), ENV_COMPAT_PRECEDENCE: "from-environment",
  })
})

test("quoted exports with trailing semicolons keep node:util parseEnv behavior", async () => {
  const contents = [
    'export ENV_COMPAT_TOKEN="abc123"; # shell-compatible export',
    'export ENV_COMPAT_HASH="abc#def"; # quoted hash',
    "export ENV_COMPAT_SINGLE='abc123'; # single quotes",
  ].join("\n")
  const actual = await loadEnv(contents)
  const expected = parseEnv(contents)
  expect(actual).toEqual(expected)
})
