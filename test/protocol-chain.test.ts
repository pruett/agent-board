import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import {
  allowedVerbs,
  channelAbove,
  channelBelow,
  childrenOf,
  contributors,
  isContributor,
  mainChannel,
  mayUse,
  orgContextChannel,
  parentOf,
  projectChannel,
  projectContextChannel,
  refusal,
  roles,
  verbs,
  workChannel,
} from "@agent-board/protocol"

describe("chain: parents and children", () => {
  test("owner > orchestrator > lead > contributors", () => {
    expect(parentOf("owner")).toEqual(Option.none())
    expect(parentOf("orchestrator")).toEqual(Option.some("owner"))
    expect(parentOf("lead")).toEqual(Option.some("orchestrator"))
    for (const c of contributors) expect(parentOf(c)).toEqual(Option.some("lead"))
    expect(childrenOf("owner")).toEqual(["orchestrator"])
    expect(childrenOf("orchestrator")).toEqual(["lead"])
    expect(childrenOf("lead")).toEqual(["implementer", "reviewer", "researcher"])
    for (const c of contributors) expect(childrenOf(c)).toEqual([])
  })

  test("every role but the owner has a parent, and is its parent's child", () => {
    for (const role of roles) {
      const parent = parentOf(role)
      if (role === "owner") expect(Option.isNone(parent)).toBe(true)
      else expect(childrenOf(Option.getOrThrow(parent))).toContain(role)
    }
    expect(roles.filter(isContributor)).toEqual([...contributors])
  })
})

describe("chain: channels", () => {
  test("names", () => {
    expect(mainChannel).toBe("main")
    expect(projectChannel("suppco")).toBe("p/suppco")
    expect(workChannel("suppco")).toBe("p/suppco/work")
    expect(orgContextChannel).toBe("context/org")
    expect(projectContextChannel("suppco")).toBe("context/suppco")
  })

  test("each role's tasks arrive in one channel: main for the orchestrator, then one per neighbouring pair below", () => {
    expect(channelAbove("owner")).toEqual(Option.none())
    expect(channelAbove("orchestrator")).toEqual(Option.some("main"))
    expect(channelAbove("lead", "suppco")).toEqual(Option.some("p/suppco"))
    expect(channelAbove("implementer", "suppco")).toEqual(Option.some("p/suppco/work"))
    expect(channelBelow("owner")).toEqual(Option.some("main"))
    expect(channelBelow("orchestrator", "suppco")).toEqual(Option.some("p/suppco"))
    expect(channelBelow("lead", "suppco")).toEqual(Option.some("p/suppco/work"))
    for (const c of contributors) expect(channelBelow(c, "suppco")).toEqual(Option.none())
  })

  test("a project channel needs a project", () => {
    expect(channelAbove("lead")).toEqual(Option.none())
    expect(channelAbove("reviewer")).toEqual(Option.none())
    expect(channelBelow("orchestrator")).toEqual(Option.none())
    expect(channelBelow("lead")).toEqual(Option.none())
  })

  test("the channel above a role is the channel below its parent", () => {
    for (const role of roles) {
      const parent = parentOf(role)
      if (Option.isNone(parent)) continue
      expect(channelAbove(role, "x")).toEqual(channelBelow(parent.value, "x"))
    }
  })
})

describe("chain: verbs", () => {
  test("who may use what", () => {
    expect(allowedVerbs("owner")).toEqual(["request", "answer", "remember"])
    expect(allowedVerbs("orchestrator")).toEqual(["request", "assign", "ask", "answer", "relay", "done", "fail", "wait", "cancel", "remember", "triage"])
    expect(allowedVerbs("lead")).toEqual(["assign", "ask", "answer", "done", "fail", "wait", "cancel", "remember"])
    for (const c of contributors) expect(allowedVerbs(c)).toEqual(["ask", "done", "fail", "remember"])
  })

  test("refusals name the reason", () => {
    expect(refusal("implementer", "assign")).toEqual(Option.some("an implementer has no role below it"))
    expect(refusal("reviewer", "answer")).toEqual(Option.some("a reviewer has no role below it"))
    expect(refusal("owner", "ask")).toEqual(Option.some("the owner has no role above it"))
    expect(refusal("owner", "done")).toEqual(Option.some("the owner has no role above it"))
    expect(refusal("owner", "assign")).toEqual(Option.some("the owner requests; the orchestrator assigns"))
    expect(refusal("lead", "request")).toEqual(Option.some("only the owner and the orchestrator request; a lead assigns or asks"))
    expect(refusal("lead", "assign")).toEqual(Option.none())
    expect(mayUse("implementer", "assign")).toBe(false)
    expect(mayUse("owner", "ask")).toBe(false)
    expect(mayUse("owner", "request")).toBe(true)
    expect(mayUse("orchestrator", "wait")).toBe(true)
    expect(mayUse("researcher", "cancel")).toBe(false)
  })

  test("remember is open to every role; mayUse agrees with refusal for every pair", () => {
    for (const role of roles) {
      expect(mayUse(role, "remember")).toBe(true)
      for (const verb of verbs) expect(mayUse(role, verb)).toBe(Option.isNone(refusal(role, verb)))
    }
  })
})

import { contextRefusal } from "@agent-board/protocol"

describe("chain: context", () => {
  test("only contributors are refused changing context", () => {
    for (const role of roles) expect(Option.isSome(contextRefusal(role))).toBe(isContributor(role))
  })
})
