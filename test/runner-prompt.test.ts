/** The prompt builder and the pure pieces of a session's spec. */
import { describe, expect, test } from "bun:test"
import { DateTime, Option } from "effect"
import { MessageId, Task, Thread, ThreadMessage, type Resolved } from "@agent-board/protocol"
import { buildPrompt, sessionEnv, sessionName, taskMessage, workingDirectory } from "@agent-board/runner"
import { builtInTexts as texts } from "../packages/cli/src/assets.ts"
import { makeTask, note } from "./support/runner/fakes.ts"
import before from "./fixtures/prompt-defaults.json" with { type: "json" }

const at = DateTime.makeUnsafe("2026-12-01T10:00:00Z")
const resolved = (over: Partial<Resolved> = {}): Resolved => ({
  settings: {},
  workingDirectory: Option.none(),
  roleDescription: Option.none(),
  notes: [],
  ...over,
})

describe("buildPrompt", () => {
  const task = makeTask("412", "implementer", "suppco", "Add retry to the export job.")
  const thread = new Thread({
    task,
    messages: [
      new ThreadMessage({ id: MessageId.make("416"), from: "implementer", at, text: "ask 415 → lead: retry 3 times?" }),
      new ThreadMessage({ id: MessageId.make("417"), from: "lead", at, text: "answer: 3 times, 2 s apart" }),
    ],
  })

  test("the default template: role, env, commands, role prompt, notes, then the thread with brief first", () => {
    const prompt = buildPrompt({
      texts,
      manual: "THE MANUAL",
      role: "implementer",
      roleDescription: "THE ROLE",
      notes: [note("n1", "Run the full suite.", "implementer"), note("n2", "Never test against prod.")],
      thread,
      env: { AGENT_BOARD_ROLE: "implementer", AGENT_BOARD_TASK: "412" },
    })
    const order = ["You are the implementer", "## Environment", "AGENT_BOARD_TASK=412", "## Commands", "agent-board done",
      "## Your role", "THE ROLE", "## Notes", "Run the full suite.", "Never test against prod.", "## Task 412",
      "Add retry to the export job.", "retry 3 times?", "3 times, 2 s apart"]
    const positions = order.map((s) => prompt.indexOf(s))
    expect(positions.every((p) => p >= 0)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
    expect(prompt).not.toContain("THE MANUAL")
    expect(prompt).not.toContain("agent-board assign")
  })

  test("a custom template: placeholders filled, the manual only when asked, unknown ones left alone", () => {
    const prompt = buildPrompt({
      texts,
      template: "{{role}}|{{manual}}|{{ role_prompt }}|{{nope}}\n\n\n\n{{task}}",
      manual: "THE MANUAL",
      role: "lead",
      roleDescription: "R",
      notes: [],
      thread,
    })
    expect(prompt.startsWith("lead|THE MANUAL|R|{{nope}}\n\n## Task 412")).toBe(true)
  })

  test("a parent woken after wait sees each task it assigned, where it stands and its result", () => {
    const parent = makeTask("323", "orchestrator", undefined, "Fix the README.")
    const lead = new Task({
      ...makeTask("330", "lead", "agent-board", "README.md:85"),
      state: "completed",
      result: Option.some("Fixed in c2ddb53, pushed to main"),
    })
    const prompt = buildPrompt({
      texts,
      manual: "M",
      role: "orchestrator",
      roleDescription: "R",
      notes: [],
      thread: new Thread({ task: parent, messages: [], assigned: [lead] }),
    })
    expect(prompt).toContain("### Assigned from this task\n\n- #330 lead [agent-board] completed: Fixed in c2ddb53, pushed to main")
    // A role that may stand is told which task to name with --task, from its first prompt.
    expect(prompt).toContain("pass `--task 323`")
  })

  test("the brief appears once: the thread's opening message, which is the task's root, is not repeated", () => {
    const root = new ThreadMessage({ id: MessageId.make("1"), from: "owner", at, text: "Fix the README." })
    const prompt = buildPrompt({
      texts,
      manual: "M",
      role: "orchestrator",
      roleDescription: "R",
      notes: [],
      thread: new Thread({ task: makeTask("20", "orchestrator", undefined, "Fix the README."), messages: [root] }),
    })
    expect(prompt.split("Fix the README.")).toHaveLength(2)
    expect(prompt).not.toContain("### Thread")
  })

  test("a note aimed at another role is left out; no notes means no notes section", () => {
    const prompt = buildPrompt({
      texts,
      manual: "M",
      role: "implementer",
      roleDescription: "R",
      notes: [note("n1", "for reviewers only", "reviewer")],
      thread,
    })
    expect(prompt).not.toContain("for reviewers only")
    expect(prompt).not.toContain("## Notes")
  })
})

describe("the built-in texts", () => {
  // test/fixtures/prompt-defaults.json holds what the code rendered before the texts moved into
  // config.defaults.json (now config.defaults.toml): every role, with a task (with and without a project), a preview, no task,
  // the idle orchestrator's text, and the standing follow-up message.
  test("render byte-identical to the prompts the code built before they were data", () => {
    const roles = ["orchestrator", "lead", "implementer", "reviewer", "researcher"] as const
    const out: Record<string, string> = {}
    for (const role of roles) {
      const task = makeTask("412", role, "suppco", "Add retry to the export job.")
      const child = new Task({ ...makeTask("413", "implementer", "suppco", "x"), state: "completed", result: Option.some("Done in abc") })
      const thread = new Thread({
        task,
        messages: [
          new ThreadMessage({ id: MessageId.make("412"), from: "owner", at, text: "Add retry to the export job." }),
          new ThreadMessage({ id: MessageId.make("413"), from: role, at, text: "ask 415 → lead: retry 3 times?" }),
          new ThreadMessage({ id: MessageId.make("417"), from: "lead", at, text: "answer: 3 times, 2 s apart" }),
        ],
        assigned: [child],
      })
      const bare = new Thread({ task: makeTask("7", role, undefined, "Fix the README."), messages: [] })
      const common = {
        texts,
        manual: "THE MANUAL",
        role,
        roleDescription: texts.roles[role],
        notes: [note("n1", "Run the full suite.", role), note("n2", "Never test against prod."), note("n3", "other", role === "lead" ? "reviewer" : "lead")],
        env: { AGENT_BOARD_ROLE: role, AGENT_BOARD_MACHINE: "mac-1" },
      }
      out[`${role}/thread`] = buildPrompt({ ...common, thread })
      out[`${role}/bare`] = buildPrompt({ ...common, thread: bare, notes: [] })
      out[`${role}/preview`] = buildPrompt({ ...common, taskText: "## Task <id>\n\n(the task, its brief and its thread go here)" })
      out[`${role}/none`] = buildPrompt({ ...common })
      out[`${role}/idle`] = buildPrompt({ ...common, taskText: texts.idle })
      out[`${role}/taskMessage`] = taskMessage(thread, texts)
      out[`${role}/taskMessageBare`] = taskMessage(bare, texts)
    }
    out["template"] = texts.template
    for (const role of roles) out[`role/${role}`] = texts.roles[role].trim() + "\n"
    expect(Object.keys(out).sort()).toEqual(Object.keys(before).sort())
    for (const [key, text] of Object.entries(before)) expect([key, out[key]]).toEqual([key, text])
  })
})

describe("session spec pieces", () => {
  test("name: project-id-role, or main for the orchestrator", () => {
    expect(sessionName(makeTask("412", "implementer", "suppco"))).toBe("suppco-412-implementer")
    expect(sessionName(makeTask("7", "orchestrator", undefined))).toBe("orchestrator-7-orchestrator")
  })

  test("working directory: the machine's setting, else the default root", () => {
    const task = makeTask("1", "lead", "suppco")
    expect(workingDirectory(task, resolved({ workingDirectory: Option.some("/srv/suppco") }), "/root"))
      .toEqual({ path: "/srv/suppco", isDefault: false })
    expect(workingDirectory(task, resolved(), "/root/")).toEqual({ path: "/root/suppco", isDefault: true })
  })

  test("env: no AGENT_BOARD_PROJECT without a project, and never a URL or token", () => {
    const env = sessionEnv({ task: makeTask("7", "orchestrator", undefined), machine: "m" })
    expect(env).toEqual({ AGENT_BOARD_ROLE: "orchestrator", AGENT_BOARD_TASK: "7", AGENT_BOARD_MACHINE: "m" })
  })
})
