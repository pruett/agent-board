import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit } from "effect"
import { fill, loadOrg, loadRole } from "@board/agent"

const values = { owner: "pruett", repo: "/repo" }

describe("org files", () => {
  test("the repo's k2 file loads, with every placeholder filled", async () => {
    const k2 = await Effect.runPromise(loadRole("k2", values))
    expect(k2.meta).toEqual({ role: "k2", answers_to: "owner", model: "claude-fable-5-1" })
    expect(k2.instructions).toStartWith("You are k2, chief of staff.")
    expect(k2.instructions).not.toContain("{{")
    expect(await Effect.runPromise(loadOrg(values))).not.toContain("{{")
  })

  test("a placeholder with no value stops the launch", () => {
    expect(Effect.runSync(fill("f", "hi {{owner}}", values))).toBe("hi pruett")
    const exit = Effect.runSyncExit(fill("f", "{{owner}} {{projct}}", values))
    expect(Exit.isFailure(exit) && String(exit.cause)).toContain("{{projct}}")
  })

  test("a role file without frontmatter, with bad frontmatter, or named for another role is refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "org-"))
    mkdirSync(join(dir, "roles"))
    const write = (role: string, text: string) => writeFileSync(join(dir, "roles", `${role}.md`), text)
    write("plain", "You are plain.")
    write("bad", "---\nrole: bad\nanswers_to: nobody\nmodel: m\n---\nYou are bad.")
    write("other", "---\nrole: k2\nanswers_to: owner\nmodel: m\n---\nYou are k2.")
    write("ok", "---\nrole: ok\nanswers_to: lead\nmodel: m\n---\nYou answer to {{owner}}.")
    try {
      for (const role of ["plain", "bad", "other", "missing"]) {
        expect(Exit.isFailure(await Effect.runPromiseExit(loadRole(role, values, dir)))).toBe(true)
      }
      expect((await Effect.runPromise(loadRole("ok", values, dir))).instructions).toBe("You answer to pruett.")
    } finally {
      rmSync(dir, { recursive: true })
    }
  })
})
