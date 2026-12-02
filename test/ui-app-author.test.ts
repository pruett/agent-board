import { describe, expect, test } from "bun:test"
import { authorName } from "../packages/ui-app/src/author.ts"

describe("authorName", () => {
  test("an agent reads as role · machine", () => {
    expect(authorName("token:agent:orchestrator-m1")).toBe("orchestrator · m1")
    expect(authorName("token:agent:lead-mac-mini-2")).toBe("lead · mac-mini-2")
    expect(authorName("token:agent:owner-m1")).toBe("owner · m1")
  })
  test("a person reads as their handle", () => {
    expect(authorName("token:user:pruett")).toBe("pruett")
  })
  test("anything else is shown as is", () => {
    expect(authorName("token:agent:stranger-m1")).toBe("token:agent:stranger-m1")
    expect(authorName("token:agent:lead")).toBe("token:agent:lead")
    expect(authorName("token:agent:lead-")).toBe("token:agent:lead-")
    expect(authorName("token:user:")).toBe("token:user:")
    expect(authorName("owner")).toBe("owner")
  })
})
