/**
 * The Rex host: every agent runs interactively in a Rex terminal, laid out so the board's shape is
 * the screen's shape.
 *
 * - HQ is one Rex session, `🧭 agent-board`: the standing orchestrator, and (from `up`) the HQ map
 *   and the runner beside it.
 * - Each project is its own Rex session, `📁 <project>`, placed right after HQ: its standing lead in
 *   the first tab, and one tab per contributor (`🔨 implementer 412`), so Rex's tab spinners show
 *   who is working and who is blocked.
 *
 * Rex has no labels on terminals beyond their names, so names are the identity: a standing
 * session's block is labelled `ab-orchestrator` or `ab-lead-<project>` (its handle id); every other
 * session's handle id is its block id (`block:…`), which Rex resolves to its session by itself.
 */
import { Effect, Layer, Option, Semaphore } from "effect"
import { ambientSpawner, decodeJson, Host, type HostError, redact, SessionHandle, type SessionSpec, type SessionStatus } from "@agent-board/runner"
import { blocksOf, type PlacedBlock, Created, describe, fail, host, makeClient, RexCommands } from "./rex.ts"

export { collect, type CommandResult } from "@agent-board/runner"
export { RexCommands } from "./rex.ts"

export interface RexConfig {
  /** How long to watch a new session for Claude's folder-trust question. Default 20 seconds. */
  readonly settleSeconds?: number
}

/** The exit code reported when a terminal ended without one. */
export const unknownExitCode = -1

export {
  expectedLabel,
  hqLabel,
  boardName,
  gatewayName,
  logsOrder,
  logsTitle,
  mapName,
  postgresName,
  projectLabel,
  projectPrefix,
  runnerName,
  standingName,
} from "./names.ts"
import { hqLabel, logsOrder, logsTitle, mapName, postgresName, projectLabel, projectPrefix, standingName } from "./names.ts"

/** Whether a handle id names a standing session (a label) rather than a block (`block:…`). */
export const isStanding = (id: string): boolean => id.startsWith("ab-")

/** How each role reads in a tab header. */
export const roleIcon: Record<string, string> = {
  orchestrator: "🧭",
  lead: "⭐",
  implementer: "🔨",
  reviewer: "🔍",
  researcher: "📚",
}

/** A contributor's tab label: `🔨 implementer 412`. */
export const tabLabel = (spec: SessionSpec): string =>
  [roleIcon[spec.role] ?? "•", spec.role, spec.env.AGENT_BOARD_TASK].filter((x) => x !== undefined).join(" ")

const standingNameOf = (spec: SessionSpec): Option.Option<string> =>
  spec.role === "orchestrator"
    ? Option.some(standingName("orchestrator"))
    : spec.role === "lead" && spec.project !== undefined
    ? Option.some(standingName("lead", spec.project))
    : Option.none()

/** Builds the Rex Host on top of whatever `RexCommands` is provided. */
export const make = (config: RexConfig = {}) =>
  Effect.gen(function*() {
    const rex = yield* makeClient

    /** One start at a time per Rex session, so two tasks claimed together never make it twice. */
    const locks = new Map<string, Semaphore.Semaphore>()
    const locked = (name: string) => {
      let lock = locks.get(name)
      if (lock === undefined) locks.set(name, lock = Semaphore.makeUnsafe(1))
      return lock.withPermit
    }

    /** Find the block labelled `name` in the session labelled `sessionLabel`. */
    const findBlock = (operation: string, sessionLabel: string, name: string) =>
      Effect.gen(function*() {
        const session = yield* rex.sessionByLabel(operation, sessionLabel)
        if (Option.isNone(session)) return Option.none<{ sessionId: string; blockId: string }>()
        const view = yield* rex.view(operation, session.value.session_id)
        const block = blocksOf(view).find((b) => b.label === name)
        return block === undefined
          ? Option.none()
          : Option.some({ sessionId: session.value.session_id, blockId: block.blockId })
      })

    /** A standing session's block, searched in HQ and every project session. */
    const findStanding = (operation: string, name: string) =>
      Effect.gen(function*() {
        yield* rex.reclaim(operation)
        const all = yield* rex.sessions(operation)
        for (const s of all) {
          if (s.label !== hqLabel && !s.label.startsWith(projectPrefix)) continue
          const block = blocksOf(yield* rex.view(operation, s.session_id)).find((b) => b.label === name)
          if (block !== undefined) return Option.some(block.blockId)
        }
        return Option.none<string>()
      })

    /** Keep HQ first and each project session right after HQ (and after the projects already there). */
    const place = (sessionId: string) =>
      Effect.gen(function*() {
        const all = yield* rex.sessions("start")
        const hq = all.findIndex((s) => s.label === hqLabel)
        if (hq === -1) return
        const after = all.slice(hq + 1).find((s) => s.session_id !== sessionId && !s.label.startsWith(projectPrefix))
        yield* rex.api("start", "session.move", {
          session_id: sessionId,
          ...(after === undefined ? {} : { before_session_id: after.session_id }),
        }, Created).pipe(Effect.ignore)
      })

    /**
     * Open `argv` in a new tab of the session labelled `sessionLabel`, making the session (with this
     * tab as its first) when it does not exist. Returns the new block, labelled `blockLabel`.
     */
    const open = (
      spec: SessionSpec,
      sessionLabel: string,
      windowLabel: string,
      blockLabel: string,
      argv: ReadonlyArray<string>,
    ) =>
      locked(sessionLabel)(Effect.gen(function*() {
        const startFailed = (reason: string) => fail("start", redact(reason, spec.env))
        const existing = yield* rex.sessionByLabel("start", sessionLabel)
        const result = yield* rex.rex(
          Option.isNone(existing)
            ? ["new", sessionLabel, "--window", windowLabel, "-c", spec.cwd, "--keep-open", "--json", "--", ...argv]
            : ["window", "new", windowLabel, "-s", existing.value.session_id, "-c", spec.cwd, "--keep-open", "--focus=false", "--json", "--", ...argv],
        ).pipe(Effect.mapError((e) => startFailed(e.reason)))
        if (result.exitCode !== 0) return yield* startFailed(`rex could not open "${blockLabel}": ${describe(result)}`)
        const out = decodeJson(Created, result.stdout)
        const sessionId = Option.isNone(existing) ? out.pipe(Option.flatMap((o) => Option.fromNullishOr(o.session_id))) : Option.some(existing.value.session_id)
        const blockId = out.pipe(Option.flatMap((o) =>
          Option.fromNullishOr(o.block_ids?.[0] ?? o.initial_windows?.[0]?.block_ids?.[0])
        ))
        if (Option.isNone(sessionId) || Option.isNone(blockId)) return yield* startFailed(`rex printed no block for "${blockLabel}"`)
        yield* rex.setBlockLabel("start", sessionId.value, blockId.value, blockLabel).pipe(Effect.ignore)
        if (Option.isNone(existing) && sessionLabel !== hqLabel) yield* place(sessionId.value)
        return { sessionId: sessionId.value, blockId: blockId.value }
      }))

    /**
     * After fleet's `settle`: Claude asks before working in a folder it has not seen. Watch the new
     * terminal until it works or is idle, choosing "Yes, I trust this folder" if asked.
     */
    const settle = (blockId: string) =>
      Effect.gen(function*() {
        for (let i = 0; i < (config.settleSeconds ?? 20) * 2; i++) {
          const screen = yield* rex.capture(blockId)
          if (screen.includes("trust this folder")) {
            const chosen = screen.split("\n").find((line) => line.includes("❯")) ?? ""
            yield* rex.sendKeys(blockId, chosen.includes("Yes") ? ["enter"] : ["down", "enter"]).pipe(Effect.ignore)
            return
          }
          if (!(yield* rex.isAlive(blockId))) return
          const status = yield* rex.statusOf(blockId)
          if (Option.isSome(status) && (status.value.state === "working" || status.value.state === "done")) return
          yield* Effect.sleep("500 millis")
        }
      })

    /** Paste text into a terminal and press Return: how a standing session gets its next task. */
    const sendMessage = (blockId: string, text: string) =>
      Effect.gen(function*() {
        const holder = yield* rex.sessionOf("start", blockId)
        if (Option.isNone(holder)) return yield* fail("start", `no session holds ${blockId}`)
        const pasted = yield* rex.rex([
          "api", "call", "block.event",
          JSON.stringify({ session_id: holder.value.sessionId, block_id: blockId, event: { type: "paste", payload: { text } } }),
        ])
        if (pasted.exitCode !== 0) return yield* fail("start", `rex could not paste into ${blockId}: ${describe(pasted)}`)
        yield* Effect.sleep("300 millis")
        yield* rex.sendKeys(blockId, ["enter"])
      })

    /**
     * A standing session: the orchestrator in HQ's first tab, a project's lead in its session's
     * first tab. The first task starts it with the whole prompt; each later one is pasted in.
     */
    const startStanding = (spec: SessionSpec, name: string) =>
      locked(name)(Effect.gen(function*() {
        const [sessionLabel, windowLabel] = spec.role === "lead" && spec.project !== undefined
          ? [projectLabel(spec.project), `${roleIcon.lead} lead`]
          : [hqLabel, `${roleIcon.orchestrator} HQ`]
        const found = yield* findBlock("start", sessionLabel, name)
        if (Option.isSome(found) && (yield* rex.isAlive(found.value.blockId))) {
          yield* sendMessage(found.value.blockId, spec.followUp ?? spec.prompt).pipe(
            Effect.mapError((e) => fail("start", redact(e.reason, spec.env))),
          )
          return new SessionHandle({ host, id: name, where: `Rex: sent to the standing ${spec.role}, "${name}"` })
        }
        if (Option.isSome(found)) yield* rex.rex(["block", "close", "-s", found.value.blockId, found.value.blockId]).pipe(Effect.ignore)
        // A standing session works on many tasks, so its environment names none; each task's message does.
        const { AGENT_BOARD_TASK: _, ...env } = spec.env
        const envArgs = Object.entries(env).map(([k, v]) => `${k}=${v}`)
        const opened = yield* open(spec, sessionLabel, windowLabel, name, ["env", ...envArgs, ...spec.command, ...(spec.promptArgs ?? []), spec.prompt])
        yield* settle(opened.blockId)
        return new SessionHandle({ host, id: name, where: `Rex: standing ${spec.role} in "${sessionLabel}" (${opened.blockId})` })
      }))

    const start = Effect.fn("RexHost.start")(function*(spec: SessionSpec) {
      const standing = standingNameOf(spec)
      if (Option.isSome(standing)) return yield* startStanding(spec, standing.value)
      const envArgs = Object.entries(spec.env).map(([k, v]) => `${k}=${v}`)
      const sessionLabel = spec.project === undefined ? hqLabel : projectLabel(spec.project)
      const opened = yield* open(spec, sessionLabel, tabLabel(spec), spec.name, ["env", ...envArgs, ...spec.command, ...(spec.promptArgs ?? []), spec.prompt])
      yield* settle(opened.blockId)
      return new SessionHandle({ host, id: opened.blockId, where: `Rex: tab "${tabLabel(spec)}" in "${sessionLabel}" (${opened.blockId})` })
    })

    /**
     * After a failed start: give renamed sessions their names back; drop the project's Rex session
     * when it has no blocks left (the next start makes it again; a missing one it makes anyway); and
     * close blocks the failed start left behind: any labelled with the spec's name, or for a standing
     * session only a dead one, since a live one is the standing session itself. HQ is never dropped.
     */
    const repair = Effect.fn("RexHost.repair")(function*(spec: SessionSpec, _failure: HostError) {
      const sessionLabel = spec.project === undefined ? hqLabel : projectLabel(spec.project)
      const name = Option.getOrElse(standingNameOf(spec), () => spec.name)
      const standing = isStanding(name)
      yield* locked(sessionLabel)(Effect.gen(function*() {
        const session = yield* rex.sessionByLabel("repair", sessionLabel)
        if (Option.isNone(session)) return
        const view = yield* rex.view("repair", session.value.session_id)
        const blocks = blocksOf(view)
        if (blocks.length === 0 && sessionLabel !== hqLabel) {
          const killed = yield* rex.rex(["kill", session.value.session_id])
          if (killed.exitCode !== 0) return yield* fail("repair", `rex kill ${session.value.session_id} failed: ${describe(killed)}`)
          return
        }
        for (const block of blocks.filter((b) => b.label === name)) {
          if (standing && (yield* rex.isAlive(block.blockId))) continue
          yield* rex.rex(["block", "close", "-s", block.blockId, block.blockId]).pipe(Effect.ignore)
        }
      }))
    })

    const blockOf = (operation: string, handle: SessionHandle) =>
      handle.host !== host || handle.id === ""
        ? Effect.fail(fail(operation, `not a rex handle: host "${handle.host}", id "${handle.id}"`))
        : isStanding(handle.id)
        ? findStanding(operation, handle.id)
        : Effect.succeed(Option.some(handle.id))

    const status = Effect.fn("RexHost.status")(function*(handle: SessionHandle) {
      const block = yield* blockOf("status", handle)
      if (Option.isNone(block)) return { _tag: "Exited", code: unknownExitCode } satisfies SessionStatus
      const proc = yield* rex.processOf(block.value)
      if (Option.isNone(proc)) return { _tag: "Exited", code: unknownExitCode } satisfies SessionStatus
      const exit = proc.value.last_exit ?? null
      if (exit === null) return { _tag: "Running" } satisfies SessionStatus
      return { _tag: "Exited", code: exit.exit_code ?? unknownExitCode } satisfies SessionStatus
    })

    const stop = Effect.fn("RexHost.stop")(function*(handle: SessionHandle) {
      // A standing session outlives each of its tasks; only its own exit, or a person, ends it.
      if (handle.host === host && isStanding(handle.id)) return
      const block = yield* blockOf("stop", handle)
      if (Option.isNone(block)) return
      const result = yield* rex.rex(["block", "close", "-s", block.value, block.value])
      if (result.exitCode !== 0 && (yield* rex.processOf(block.value)).pipe(Option.isSome)) {
        return yield* fail("stop", `rex block close ${block.value} failed: ${describe(result)}`)
      }
    })

    const show = Effect.fn("RexHost.show")(function*(handle: SessionHandle) {
      const block = yield* blockOf("show", handle)
      if (Option.isNone(block)) return
      const holder = yield* rex.sessionOf("show", block.value)
      if (Option.isNone(holder)) return
      const sessionId = holder.value.sessionId
      yield* rex.api("show", "session.focus_block", { session_id: sessionId, block_id: block.value }, Created).pipe(Effect.ignore)
      // Switching the app to that session needs Remote Control; without it there is nothing more to do.
      yield* rex.rex(["--timeout", "3s", "do", "session.select", `session_id=${sessionId}`]).pipe(Effect.ignore)
    })

    /** The projects with a live standing lead, read from the `📁 <project>` sessions. */
    const projects = Effect.fn("RexHost.projects")(function*() {
      yield* rex.reclaim("projects")
      const found: Array<string> = []
      for (const s of yield* rex.sessions("projects")) {
        if (!s.label.startsWith(projectPrefix)) continue
        const project = s.label.slice(projectPrefix.length)
        const lead = blocksOf(yield* rex.view("projects", s.session_id)).find((b) => b.label === standingName("lead", project))
        if (lead !== undefined && (yield* rex.isAlive(lead.blockId))) found.push(project)
      }
      return found
    })

    /** Close the project's Rex session, and with it its lead and every contributor. */
    const closeProject = Effect.fn("RexHost.closeProject")(function*(project: string) {
      const session = yield* rex.sessionByLabel("closeProject", projectLabel(project))
      if (Option.isNone(session)) return
      const result = yield* rex.rex(["kill", session.value.session_id])
      if (result.exitCode !== 0) return yield* fail("closeProject", `rex kill ${session.value.session_id} failed: ${describe(result)}`)
    })

    return Host.of({ start, repair, status, stop, show, projects, closeProject })
  })

/** A pane of HQ's logs tab: its label, and what it runs. */
export interface LogsPane {
  readonly name: string
  readonly cwd: string
  readonly argv: ReadonlyArray<string>
  /**
   * Whether the pane's program answers (a server: its port). A running process that does not is
   * restarted. Without it, a running process is enough.
   */
  readonly serving?: Effect.Effect<boolean>
  /**
   * Run once this pane has been started, before any pane after it in `wanted` is started (the
   * runner: until it shares 1Password values, so the servers after it need no unlock). Not run for a
   * pane that was already running, nor when no pane after it needs starting.
   */
  readonly started?: Effect.Effect<void>
}

/** What `up` needs beyond the host: find HQ's panes, open the map beside the orchestrator and the logs tab's panes. */
export const hq = Effect.gen(function*() {
  const rex = yield* makeClient

  /** The live block labelled `name` in HQ, if any. */
  const live = (name: string) =>
    Effect.gen(function*() {
      const session = yield* rex.sessionByLabel("up", hqLabel)
      if (Option.isNone(session)) return Option.none<string>()
      const block = blocksOf(yield* rex.view("up", session.value.session_id)).find((b) => b.label === name)
      if (block === undefined) return Option.none<string>()
      if (yield* rex.isAlive(block.blockId)) return Option.some(block.blockId)
      yield* rex.rex(["block", "close", "-s", block.blockId, block.blockId]).pipe(Effect.ignore)
      return Option.none<string>()
    })

  /** HQ's Rex session id, if HQ is open. */
  const session = rex.sessionByLabel("up", hqLabel).pipe(Effect.map(Option.map((s) => s.session_id)))

  /** Open `argv` in a pane beside `anchor`, labelled `name`; returns its block. */
  const split = (anchor: string, direction: "right" | "below" | "above", ratio: number, name: string, cwd: string, argv: ReadonlyArray<string>) =>
    Effect.gen(function*() {
      const result = yield* rex.rex([
        "run", "-s", anchor, "-b", anchor, "--split", direction, "--ratio", String(ratio),
        "--label", name, "--focus=false", "-c", cwd, "--json", "--", ...argv,
      ])
      if (result.exitCode !== 0) return yield* fail("up", `rex could not open ${name}: ${describe(result)}`)
      const block = decodeJson(Created, result.stdout).pipe(Option.flatMap((o) => Option.fromNullishOr(o.block_ids?.[0])))
      if (Option.isNone(block)) return yield* fail("up", `rex printed no block for ${name}`)
      return block.value
    })

  /** Open `argv` in a new tab of the session, the tab titled `title`, the block labelled `name`; returns its block. */
  const newTab = (sessionId: string, title: string, name: string, cwd: string, argv: ReadonlyArray<string>) =>
    Effect.gen(function*() {
      const result = yield* rex.rex(["window", "new", title, "-s", sessionId, "-c", cwd, "--focus=false", "--json", "--", ...argv])
      if (result.exitCode !== 0) return yield* fail("up", `rex could not open ${name}: ${describe(result)}`)
      const block = decodeJson(Created, result.stdout).pipe(Option.flatMap((o) => Option.fromNullishOr(o.block_ids?.[0])))
      if (Option.isNone(block)) return yield* fail("up", `rex printed no block for ${name}`)
      yield* rex.setBlockLabel("up", sessionId, block.value, name).pipe(Effect.ignore)
      return block.value
    })

  /**
   * HQ's one logs tab: `wanted` (any of ab-board, ab-gateway, ab-postgres, ab-runner) stacked top to bottom in
   * that order, whatever order `wanted` lists them in. Missing panes are started in `wanted`'s order,
   * each one's `started` run before the next is started. The tab is the window titled "logs" (the one holding our panes, when several are),
   * else the window holding any of them; only when there is neither is a new tab opened. A pane
   * live anywhere in HQ is left where it is; a missing one is split above the next pane of its tab
   * below its slot, else below the one above it. A pane whose process has exited, or runs but fails
   * its `serving` check, is closed and started again in its slot. Returns each wanted pane's block
   * (top to bottom), whether it was started, and `restarted` when a running program that was not serving was replaced.
   */
  const logs = (anchor: string, wanted: ReadonlyArray<LogsPane>) =>
    Effect.gen(function*() {
      const holder = yield* rex.sessionOf("up", anchor)
      if (Option.isNone(holder)) return yield* fail("up", `no session holds ${anchor}`)
      const { sessionId } = holder.value
      let view = holder.value.view
      const slot = (name: string) => logsOrder.indexOf(name)

      // Our live panes anywhere in HQ (the first of each label); dead ones are closed.
      const live = new Map<string, PlacedBlock>()
      const closed = new Set<string>()
      const notServing = new Set<string>()
      for (const b of blocksOf(view)) {
        if (slot(b.label) === -1 || live.has(b.label)) continue
        const serving = wanted.find((w) => w.name === b.label)?.serving
        const alive = yield* rex.isAlive(b.blockId)
        if (alive && (serving === undefined || (yield* serving))) live.set(b.label, b)
        else {
          if (alive) notServing.add(b.label)
          yield* rex.rex(["block", "close", "-s", b.blockId, b.blockId]).pipe(Effect.ignore)
          closed.add(b.blockId)
        }
      }
      // Closing a tab's last block removes the tab: look again, so no pane is split against a closed block.
      if (closed.size > 0) view = yield* rex.view("up", sessionId)
      const ours = [...live.values()]
      const named = (view.windows ?? []).filter((w) => w.label === logsTitle).map((w) => w.window_id)
      const windowId = named.find((id) => ours.some((b) => b.windowId === id)) ?? named[0] ??
        logsOrder.map((name) => live.get(name)?.windowId).find((id) => id !== undefined)
      // The tab's column: our live panes in it, in slot order; and any block in it, for a tab with none of ours.
      const column = ours.filter((b) => b.windowId === windowId).map((b) => ({ name: b.label, blockId: b.blockId }))
      column.sort((a, b) => slot(a.name) - slot(b.name))
      let other = blocksOf(view).find((b) => b.windowId === windowId && !closed.has(b.blockId))?.blockId

      const out: Array<{ readonly name: string; readonly blockId: string; readonly started: boolean; readonly restarted?: true }> = []
      for (const [i, pane] of wanted.entries()) {
        const found = live.get(pane.name)
        if (found !== undefined) {
          out.push({ name: pane.name, blockId: found.blockId, started: false })
          continue
        }
        const below = column.find((c) => slot(c.name) > slot(pane.name))
        const above = column.findLast((c) => slot(c.name) < slot(pane.name))
        const ratio = pane.name === postgresName ? 35 : 50
        const blockId = below !== undefined
          ? yield* split(below.blockId, "above", ratio, pane.name, pane.cwd, pane.argv)
          : above !== undefined
          ? yield* split(above.blockId, "below", ratio, pane.name, pane.cwd, pane.argv)
          : other !== undefined
          ? yield* split(other, "below", ratio, pane.name, pane.cwd, pane.argv)
          : yield* newTab(sessionId, logsTitle, pane.name, pane.cwd, pane.argv)
        other ??= blockId
        column.push({ name: pane.name, blockId })
        column.sort((a, b) => slot(a.name) - slot(b.name))
        out.push({ name: pane.name, blockId, started: true, ...(notServing.has(pane.name) ? { restarted: true as const } : {}) })
        if (pane.started !== undefined && wanted.slice(i + 1).some((w) => !live.has(w.name))) yield* pane.started
      }
      return out.sort((a, b) => slot(a.name) - slot(b.name))
    })

  /** Put HQ first in Rex's session list and ask the app to show it (needs Remote Control; best effort). */
  const select = Effect.gen(function*() {
    const all = yield* rex.sessions("up")
    const session = all.find((s) => s.label === hqLabel)
    if (session === undefined) return
    const first = all[0]
    if (first !== undefined && first.session_id !== session.session_id) {
      yield* rex.api("up", "session.move", { session_id: session.session_id, before_session_id: first.session_id }, Created).pipe(Effect.ignore)
    }
    yield* rex.rex(["--timeout", "3s", "do", "session.select", `session_id=${session.session_id}`]).pipe(Effect.ignore)
  })

  /** The HQ map, `argv`, beside the orchestrator (60% of HQ's tab, on the right); returns its block. */
  const openMap = (cwd: string, argv: ReadonlyArray<string>) =>
    Effect.gen(function*() {
      const orchestrator = yield* live(standingName("orchestrator"))
      if (Option.isNone(orchestrator)) return yield* fail("map", "no orchestrator in HQ to open the map beside; run agent-board up")
      return yield* split(orchestrator.value, "right", 60, mapName, cwd, argv)
    })

  /** Close a block; a block already gone is not a failure. */
  const close = (blockId: string) => rex.rex(["block", "close", "-s", blockId, blockId]).pipe(Effect.ignore)

  return { session, live, split, logs, select, openMap, close }
})

/** The Rex Host over a `RexCommands` the caller provides (tests use a fake). */
export const layerNoDeps = (config: RexConfig = {}): Layer.Layer<Host, never, RexCommands> => Layer.effect(Host, make(config))

/** The Rex Host, running the real `rex` through the program's `ChildProcessSpawner`. */
export const layer = (config: RexConfig = {}): Layer.Layer<Host> =>
  layerNoDeps(config).pipe(Layer.provide(RexCommands.layer), Layer.provide(ambientSpawner("rex")))
