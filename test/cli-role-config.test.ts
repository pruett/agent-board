/** This machine's role files: frontmatter for runtime settings, then the role prompt. */
import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Result } from "effect"
import { parseRoleFile, readRoleConfig } from "../packages/cli/src/roleConfig.ts"

describe("role files", () => {
  test("frontmatter sets model, command and env; the body is the role prompt", () => {
    const parsed = parseRoleFile("---\nmodel: sonnet\ncommand: claude --verbose\nenv:\n  N: 3\n---\nBe brief.\n", "x.md")
    expect(Result.getOrThrow(parsed)).toEqual({ prompt: "Be brief.", model: "sonnet", command: ["claude", "--verbose"], env: { N: "3" } })
  })

  test("commented-out frontmatter and an empty body change nothing; no frontmatter is all body", () => {
    expect(Result.getOrThrow(parseRoleFile("---\n# model: opus\n---\n", "x.md"))).toEqual({})
    expect(Result.getOrThrow(parseRoleFile("Just a prompt.", "x.md"))).toEqual({ prompt: "Just a prompt." })
  })

  test("a bad field is an error naming the file", () => {
    const parsed = parseRoleFile("---\nmodel: [1, 2]\n---\nx", "/cfg/roles/lead.md")
    expect(Result.isFailure(parsed)).toBe(true)
    if (Result.isFailure(parsed)) expect(parsed.failure.reason).toContain("/cfg/roles/lead.md")
  })

  test("readRoleConfig reads prompt.md and roles/<role>.md beside the settings file", async () => {
    const home = mkdtempSync(join(tmpdir(), "ab-cfg-"))
    mkdirSync(join(home, "agent-board", "roles"), { recursive: true })
    writeFileSync(join(home, "agent-board", "prompt.md"), "T {{task}}")
    writeFileSync(join(home, "agent-board", "roles", "lead.md"), "---\nmodel: opus\n---\nLead well.")
    const env = { XDG_CONFIG_HOME: home }
    expect(await Effect.runPromise(readRoleConfig("lead", env))).toEqual({ template: "T {{task}}", prompt: "Lead well.", model: "opus" })
    expect(await Effect.runPromise(readRoleConfig("reviewer", env))).toEqual({ template: "T {{task}}" })
  })
})
