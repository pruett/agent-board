/**
 * `up`: open agent-board's HQ in Herdr, after `fleet up`. Idempotent: each part is looked up by its
 * fixed name and started only when it is not running.
 *
 * 1. The orchestrator, standing and idle, as the first pane of the HQ space (`ab-hq`).
 * 2. This machine's runner, as a tab in HQ (`ab-runner`).
 * 3. Herdr switched to HQ.
 */
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { Console, Effect, Option } from "effect"
import { Command } from "effect/cli"
import { Entries } from "@agent-board/protocol"
import { agentCommand, buildPrompt, Host, SessionSpec } from "@agent-board/runner"
import * as Herdr from "@agent-board/host-herdr"
import { builtInRole, manual } from "../assets.ts"
import { Refused, refused } from "../errors.ts"
import { readRoleConfig } from "../roleConfig.ts"
import { readSettings } from "../settings.ts"
import { asCaller } from "../who.ts"

/** The runner's terminal in HQ. */
export const runnerName = "ab-runner"

/** What the idle orchestrator is told in place of a task. */
const noTask = `## No task yet

You are up before any task. The owner may type to you here: answer from the board, and file new
work they ask for with \`agent-board request\`. Tasks arrive as messages headed \`## Task <id>\`.
Until then, wait.`

const sh = (argv: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    const proc = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    return { stdout, exitCode }
  })

/** Whether hc has a live terminal of this name. */
const live = (name: string) =>
  sh(["hc", "get", name, "--json"]).pipe(
    Effect.map((r) => {
      if (r.exitCode !== 0) return false
      try {
        return (JSON.parse(r.stdout) as { state?: string }).state === "live"
      } catch {
        return false
      }
    }),
  )

export const up = Command.make(
  "up",
  {},
  Effect.fn(function*() {
    const settings = yield* readSettings()
    if (settings.host !== "herdr") {
      return yield* new Refused({ message: "the headless host has no HQ to open; run `agent-board runner`" })
    }
    if (!Bun.which("hc")) return yield* new Refused({ message: "hc is not on the PATH; agent-board up needs Herdr" })

    // 1. The orchestrator, idle, in HQ: the Herdr host opens ab-hq for it.
    const orchestrator = Herdr.standingName("orchestrator")
    if (yield* live(orchestrator)) {
      yield* Console.log(`orchestrator: running (${orchestrator})`)
    } else {
      const local = yield* readRoleConfig("orchestrator").pipe(Effect.mapError((e) => new Refused({ message: e.reason })))
      const resolved = yield* asCaller(() =>
        Entries.use((e) => e.resolve({ project: Option.none(), role: "orchestrator", machine: settings.machine })).pipe(
          Effect.mapError(refused),
        )
      )
      const cwd = `${settings.defaultRoot.replace(/\/+$/, "")}/orchestrator`
      mkdirSync(cwd, { recursive: true })
      const env = { AGENT_BOARD_ROLE: "orchestrator", AGENT_BOARD_MACHINE: settings.machine, ...local.env }
      const withModel = local.model === undefined
        ? resolved
        : { ...resolved, settings: { ...resolved.settings, "orchestrator.model": local.model } }
      const spec = new SessionSpec({
        name: "orchestrator",
        role: "orchestrator",
        cwd: Option.getOrElse(resolved.workingDirectory, () => cwd),
        command: agentCommand(
          "orchestrator",
          withModel,
          local.command === undefined ? settings.commands : { ...settings.commands, orchestrator: local.command },
        ),
        prompt: buildPrompt({
          ...(local.template === undefined ? {} : { template: local.template }),
          manual,
          role: "orchestrator",
          roleDescription: local.prompt ?? Option.getOrElse(resolved.roleDescription, () => builtInRole("orchestrator") ?? ""),
          notes: resolved.notes,
          taskText: noTask,
          env,
        }),
        env,
      })
      const handle = yield* Host.use((h) => h.start(spec)).pipe(
        Effect.provide(Herdr.layer()),
        Effect.mapError((e) => new Refused({ message: `could not start the orchestrator: ${e.reason}` })),
      )
      yield* Console.log(`orchestrator: started (${handle.where})`)
    }

    // 2. The runner, as a tab in HQ.
    if (yield* live(runnerName)) {
      yield* Console.log(`runner: running (${runnerName})`)
    } else {
      yield* sh(["hc", "rm", runnerName])
      const started = yield* sh([
        "hc", "run", "--bg", "--json", "--no-parent", "--keep", "--no-notify",
        "--label", `herdr.space=${Herdr.hqSpace}`, "--label", "agent-board.role=runner",
        "--name", runnerName, "--cwd", homedir(), "--", "agent-board", "runner",
      ])
      if (started.exitCode !== 0) return yield* new Refused({ message: `could not start the runner: ${started.stdout.trim()}` })
      yield* Console.log(`runner: started (${runnerName})`)
    }

    // 3. Show HQ.
    yield* sh(["herdr-app", "do", "space.rename", "--id", Herdr.hqSpace, "--name", Herdr.hqName])
    yield* sh(["herdr-app", "do", "space.select", "--id", Herdr.hqSpace])
    yield* Console.log(`HQ: ${Herdr.hqName}`)
  }),
).pipe(Command.withDescription("Open HQ in Herdr: the orchestrator, idle, and this machine's runner; safe to rerun"))
