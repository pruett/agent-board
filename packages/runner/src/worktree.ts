/**
 * A build session's workspace (docs/design/phases.md, "Code, not prompts"): before a build-phase
 * session starts, the runner makes sure the project's checkout exists (cloning it from the `repo`
 * setting when missing), then gives the task its own git worktree on a new branch, and the session
 * starts there. The project's review (`agent-board worktree remove`) removes the worktree after merge with `removeWorktree`.
 *
 * Layout: the worktree of task 412 for the checkout `/srv/suppco` is
 * `/srv/.worktrees/suppco/ab-412`, beside the checkout and never inside it.
 *
 * Branch rule (no org rule is read yet): a task whose brief names a ticket (`LIN-123`, `#123`) gets
 * `<ticket>-<slug>-<task id>`, the slug made from the PRD Tasks row's "what" cell (or the brief's
 * first line), lower case, at most 48 characters; any other task gets `ab-<task id>`. The task id
 * makes the branch unique per task, so two tasks of one ticket never share a branch. A ticket the board records
 * on the task (`ticket`, or the label `ab.ticket`) wins over one found in the brief.
 */
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { Data, Effect, Semaphore } from "effect"
import type { Task } from "@agent-board/protocol"

/** A git step for a workspace failed; `reason` says which and why. */
export class WorkspaceError extends Data.TaggedError("WorkspaceError")<{ readonly reason: string }> {}

/** A task's workspace: its worktree, the branch it is on, and the main checkout it came from. */
export interface Workspace {
  readonly path: string
  readonly branch: string
  readonly checkout: string
  /** What a new branch was cut from; absent when the worktree or branch already existed. */
  readonly base?: string
}

/**
 * A value the board may record on a task that this package's `Task` does not declare yet (the
 * phase, the agent, the ticket): a field of that name, else the label `ab.<name>`. Read defensively,
 * so a task without them, or a protocol that adds them later, both work.
 */
export const taskExtra = (task: Task, name: string): string | undefined => {
  const t = task as unknown as { readonly [key: string]: unknown; readonly labels?: unknown }
  const own = t[name]
  if (typeof own === "string" && own.trim() !== "") return own.trim()
  const labels = t.labels
  if (typeof labels === "object" && labels !== null) {
    const value = (labels as Record<string, unknown>)[`ab.${name}`]
    if (typeof value === "string" && value.trim() !== "") return value.trim()
  }
  return undefined
}

const slugify = (text: string, max: number): string =>
  text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "")

/** `LIN-123` or `#123` in a text, as written; none when there is none. */
const ticketIn = (text: string): string | undefined =>
  /\b([A-Z][A-Z0-9]{1,9}-[0-9]+)\b/.exec(text)?.[1] ?? /(?:^|\s|\()#([0-9]+)\b/.exec(text)?.[1]

/**
 * The branch a task's worktree is made on; see the module's comment for the rule. `recorded`: the
 * ticket the board records on the task (`ab.ticket`, from the PRD's Source at approval).
 */
export const branchName = (task: Task, recorded?: string): string => {
  const brief = task.brief.trim()
  const ticket = recorded ?? taskExtra(task, "ticket") ?? ticketIn(brief)
  if (ticket === undefined) return `ab-${task.id}`
  const cells = brief.split("|").map((c) => c.trim())
  // A PRD Tasks row: `T2 | what | files | after | agent`; the slug is its "what".
  const what = cells.length > 1 ? cells[1]! : brief.split("\n")[0]!
  const slug = slugify(what.replace(ticket, ""), 48)
  const id = slugify(ticket, 24)
  // The task id keeps two tasks of one ticket and title on their own branches.
  const name = `${slug === "" ? id : `${id}-${slug}`}-${slugify(task.id, 24) || "task"}`
  return /^[0-9]/.test(name) ? `ab-${name}` : name
}

/** Where a task's worktree lives: `<checkout's parent>/.worktrees/<checkout's name>/ab-<task id>`. */
export const worktreePath = (checkout: string, taskId: string): string => {
  const main = resolve(checkout)
  return join(dirname(main), ".worktrees", basename(main), `ab-${taskId}`)
}

/** Runs git; fails with its stderr. Never given a token: a `repo` setting is one URL or path. */
const git = (args: ReadonlyArray<string>, cwd?: string) =>
  Effect.tryPromise({
    try: async () => {
      const proc = Bun.spawn(["git", ...args], {
        ...(cwd === undefined ? {} : { cwd }),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      return { stdout: stdout.trim(), stderr: stderr.trim(), code }
    },
    catch: (cause) => new WorkspaceError({ reason: `could not run git ${args[0]}: ${String(cause)}` }),
  })

const gitOk = (what: string, args: ReadonlyArray<string>, cwd?: string) =>
  git(args, cwd).pipe(
    Effect.flatMap((r) =>
      r.code === 0
        ? Effect.succeed(r.stdout)
        : Effect.fail(new WorkspaceError({ reason: `${what} failed (git ${args[0]}, exit ${r.code}): ${r.stderr || r.stdout || "no output"}` }))
    ),
  )

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** One lock per checkout, so two sessions of a project never clone or add worktrees at once. */
const locks = new Map<string, Semaphore.Semaphore>()
const locked = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    let lock = locks.get(key)
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1)
      locks.set(key, lock)
    }
    return lock.withPermits(1)(effect)
  })

/**
 * The project's main checkout at `path`: kept when it is a git checkout, cloned from `repo` when
 * the directory is missing or empty. Fails when it is missing and there is no `repo` setting, or
 * when the directory is something other than a checkout.
 */
export const ensureCheckout = (path: string, repo: string | undefined) =>
  locked(resolve(path), Effect.gen(function*() {
    if (isDir(path) && existsSync(join(path, ".git"))) return
    const empty = !existsSync(path) || (isDir(path) && readdirSync(path).length === 0)
    if (!empty) {
      return yield* new WorkspaceError({ reason: `${path} exists but is not a git checkout; set working_directory.<machine> to the project's checkout` })
    }
    if (repo === undefined || repo.trim() === "") {
      return yield* new WorkspaceError({
        reason: `no checkout at ${path} and no repo setting to clone it from (agent-board setting set repo <url>)`,
      })
    }
    yield* gitOk(`cloning ${repo} into ${path}`, ["clone", "--quiet", repo, path])
    yield* Effect.logInfo("cloned").pipe(Effect.annotateLogs({ repo, path }))
  }))

/** The commit a new branch starts from: the remote's default branch when there is one, else HEAD. */
const baseOf = (checkout: string) =>
  Effect.gen(function*() {
    // Best effort: an offline machine still builds from what it has.
    yield* git(["fetch", "--quiet", "origin"], checkout).pipe(Effect.ignore)
    const remote = yield* git(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD"], checkout)
    if (remote.code === 0) return "origin/HEAD"
    const head = yield* git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], checkout)
    return head.code === 0 && head.stdout !== "" ? head.stdout : "HEAD"
  })

/**
 * The task's worktree on its own branch, made when missing. A task that already has one (a later
 * session of it) gets the same worktree back; a branch that already exists is checked out, not
 * made again.
 */
export const ensureWorktree = (checkout: string, task: Task, ticket?: string, base?: string) =>
  locked(resolve(checkout), Effect.gen(function*() {
    const path = worktreePath(checkout, task.id)
    const branch = branchName(task, ticket)
    if (isDir(path) && existsSync(join(path, ".git"))) {
      const current = yield* git(["rev-parse", "--abbrev-ref", "HEAD"], path)
      return { path, branch: current.code === 0 && current.stdout !== "HEAD" ? current.stdout : branch, checkout } satisfies Workspace
    }
    // A worktree whose folder was deleted by hand leaves a record that blocks the path.
    yield* git(["worktree", "prune"], checkout).pipe(Effect.ignore)
    const exists = (yield* git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], checkout)).code === 0
    // A row's own base (its PRD Tasks `base` cell, `ab.base`), else the remote's default branch.
    const from = exists ? undefined : base ?? (yield* baseOf(checkout))
    if (from !== undefined && base !== undefined) yield* git(["fetch", "--quiet", "origin"], checkout).pipe(Effect.ignore)
    const args = from === undefined
      ? ["worktree", "add", "--quiet", path, branch]
      : ["worktree", "add", "--quiet", "-b", branch, path, from]
    yield* gitOk(`making the worktree ${path}`, args, checkout)
    yield* Effect.logInfo("worktree added").pipe(Effect.annotateLogs({ path, branch }))
    return { path, branch, checkout, ...(from === undefined ? {} : { base: from }) } satisfies Workspace
  }))

/** Before a build session: the checkout (cloned if missing), then the task's worktree. */
export const prepareWorkspace = (
  options: {
    readonly checkout: string
    readonly repo: string | undefined
    readonly task: Task
    readonly ticket?: string | undefined
    readonly base?: string | undefined
  },
) =>
  ensureCheckout(options.checkout, options.repo).pipe(
    Effect.andThen(ensureWorktree(options.checkout, options.task, options.ticket, options.base)),
  )

const same = (a: string, b: string): boolean => {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return resolve(a) === resolve(b)
  }
}

/**
 * Remove a task's worktree after its PR merged (the project's review). Never touches the main checkout: it removes
 * only `worktreePath(checkout, taskId)`, refuses a path that is the checkout, and leaves the branch.
 * True when a worktree was removed, false when there was none.
 */
export const removeWorktree = (checkout: string, taskId: string) =>
  locked(resolve(checkout), Effect.gen(function*() {
    const path = worktreePath(checkout, taskId)
    if (same(path, checkout)) return yield* new WorkspaceError({ reason: `refusing to remove ${path}: it is the main checkout` })
    if (!existsSync(path)) {
      yield* git(["worktree", "prune"], checkout).pipe(Effect.ignore)
      return false
    }
    yield* gitOk(`removing the worktree ${path}`, ["worktree", "remove", "--force", path], checkout)
    return true
  }))
