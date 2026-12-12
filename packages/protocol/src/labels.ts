/** The label names the protocol writes; the one place they live. Not exported from the package. */
/** Every label the protocol writes. The one place their names live. */
export const label = {
  /** Task root: the role it is for. */
  for: "ab.for",
  /** Task root: the role that made it. On a reply in main: `default`, when the board answered a question with its default. */
  from: "ab.from",
  /** Task root: request, assign, ask or failed. */
  kind: "ab.kind",
  /** Task root: the project, when there is one. */
  project: "ab.project",
  /** Task root: the task it was assigned or asked from. */
  parent: "ab.parent",
  /** Ask root: the task the question is about, which the answer lets go. */
  about: "ab.about",
  /**
   * Main thread root: the tasks blocked on the owner's answer, comma separated, oldest first. The
   * owner's reply lets go the one it names (`ab.answers`), else the oldest.
   */
  asking: "ab.asking",
  /** Owner's reply in main: the asking task it answers, when the owner named one (`answer <task>`). */
  answers: "ab.answers",
  /**
   * Owner's reply in main: the response id the owner's client gave it, also the reply's idempotency key (`answer --response`).
   * On an owner-call ask an agent answered: the message id of the owner's reply it passed on.
   */
  response: "ab.response",
  /**
   * Question (an ask's root, or the `❓` message in main): the answer it takes when nobody answers by
   * `ab.due` (`ask --default`). The take-in sweep posts it in main as a reply labelled `ab.from` `default`.
   */
  default: "ab.default",
  /** Question with `ab.default`: when it is answered with it, in milliseconds since the epoch (Workday.ts `dueAt`). */
  due: "ab.due",
  /** Ask root (or the owner's question in main): only the owner can answer it (`ask --owner-call`). */
  ownerCall: "ab.owner-call",
  /** Request root: the intent the orchestrator recorded with `triage` (see Intent.ts). */
  intent: "ab.intent",
  /** Request root: the projects that intent names, comma separated; the orchestrator assigns leads only in these. */
  intentProjects: "ab.intent.projects",
  /** Request root: a classifier's proposed intent, as `<intent> <probability> [<project>]`. */
  proposed: "ab.intent.proposed",
  /** Owner's reply in main: who posted it for the owner (`orchestrator`, for an answer given in its session). */
  via: "ab.via",
  /** Owner's reply in main: the task it was acted on for. */
  relayed: "ab.relayed",
  /** Context entry root: setting, note or role. */
  entry: "ab.entry",
  /** Context entry root: the setting key, or the role a description is for. */
  key: "ab.key",
  /** Note root: the role it is aimed at. */
  role: "ab.role",
  /** Context entry root: set when the entry was removed; its history stays. */
  retired: "ab.retired",
  /** Reply in a running task's thread: a board document it works from changed (`prd` or `rules`). */
  notice: "ab.notice",
  /** Reply: the full text of a task's result (`done`, `answer` or `failed`), as `<value>: <text>`. */
  result: "ab.result",
  /**
   * Task root: the tasks a `wait` in progress parks it on, space separated. Set before the block and
   * cleared once it waits on them, so whoever reads the task blocked with it (the runner's check, when
   * it stopped the session mid-verb) can finish the wait.
   */
  waitOn: "ab.wait",
  /** Task root: the claim that holds it now, as `<epoch>.<nonce>`; the secret is derived from the token and the nonce. */
  claim: "ab.claim",
  /** Task root: the machine whose runner started the session working on it. */
  sessionMachine: "ab.session.machine",
  /** Task root: the host that runs that session (`headless`, `herdr`). */
  sessionHost: "ab.session.host",
  /** Task root: the host's own id for the session. */
  sessionId: "ab.session.id",
  /** Task root: where the session runs, as the host describes it (a tab, a process and its log). */
  sessionWhere: "ab.session.where",
  /** Task root: when the session started, in milliseconds since the epoch. */
  sessionAt: "ab.session.at",
  /** Task root: the claim (`<epoch>.<nonce>`) the session works under; the record is current only while it matches `ab.claim`. */
  sessionClaim: "ab.session.claim",
  /** Task root: how many sessions in a row ran past the session limit and were restarted; cleared when a session parks the task. */
  restarts: "ab.restarts",
  /** Task root: the start (`ab.session.at`) of the session last counted in `ab.restarts`, so a retried restart counts once. */
  restartedSession: "ab.restarts.session",
  /**
   * Task root: who holds its claim when no runner does (a bot through the gateway), as `<holder> <lease>`:
   * the holder's id (a bot token's id) and the claim (`<epoch>.<nonce>`) it took. Current only while
   * the lease matches `ab.claim`.
   */
  holder: "ab.holder",
  /**
   * Task root: the runner stopped its session at its phase's time box and failed the task
   * (docs/design/phases.md, "Code, not prompts"); the value is the time box, e.g. `45m`.
   */
  timedOut: "ab.timed-out",
  /**
   * Phase task root: the phase it is a task of (`build`, `verify`, `review`; `review` without
   * `ab.row` for the project's review, `learn` after it; `plan` for the short plan run a builder's
   * question or a failing task starts). docs/design/phases.md, "The one human gate".
   */
  phase: "ab.phase",
  /** Phase task root: the agent it is routed to (a name in `[agents]`); absent when open for any bot. */
  agent: "ab.agent",
  /** Phase task root: the PRD Tasks row it builds (`T2`). */
  row: "ab.row",
  /**
   * Phase task root: the phases still to come for its row and the agent of each, space separated, as
   * `<phase>:<agent>` (`-` for open): `verify:claude review:codex`. The task after this one gets the rest.
   */
  next: "ab.next",
  /** Phase task root: the PRD version the owner approved it from (`5`). */
  prdVersion: "ab.prd",
  /** Phase task root: how many times it has failed; the second failure starts a plan `change`. */
  failures: "ab.failures",
  /**
   * Build task root: the project's ticket (`LIN-42`, `#123`), from its PRD's Source at approval; the
   * runner names the task's branch `<ticket>-<slug>-<task id>` from it.
   */
  ticket: "ab.ticket",
  /** Phase task root: the git branch made for it (set by whoever makes its worktree or clone). */
  branch: "ab.branch",
  /** Phase task root: where its session works (a worktree path), set with its branch. */
  workspace: "ab.workspace",
  /**
   * Phase task root: the branch or commit its branch is cut from (`origin/main`): the PRD Tasks row's
   * `base` cell at approval, else the base the runner cut the worktree from. Copied to later phases.
   */
  base: "ab.base",
  /** Phase task root: the PR its row's build opened, as its `done` named it (a link). Copied to later phases. */
  pr: "ab.pr",
  /** Phase task root: the PR's head commit, as the last phase's `done` named it. Copied to later phases. */
  head: "ab.head",
  /**
   * Phase task root: the phases that close the project once every row's review is done, with each
   * one's agent, as `ab.next` writes them (`review:codex learn:-`). Written at approval, copied along.
   */
  close: "ab.close",
  /** Build task root: the verify or review task that sent the work back, whose result holds the findings. */
  returned: "ab.returned",
  /** Phase task root: how many times verify or review sent its row back to build; the second goes to a plan `change`. */
  returns: "ab.returns",
  /**
   * Main thread root, and the `❓` reply in it: the project whose PRD waits for the owner's approval
   * (`ask --approval`). Cleared from the root once the owner approves.
   */
  approval: "ab.approval",
  /**
   * The approve claim in `context/<project>` (one approve at a time per project; each claim is a
   * message posted under `ab:approve:<project>:<n>`): the nonce of the approve call that holds it.
   * Retired when that call failed, or taken over when stale.
   */
  approvalClaim: "ab.approval.claim",
  /**
   * Project note root (org context): the PRD version the owner approved. On a request's root in main,
   * when its own PRD was approved (`approve --request`): one label per project, `ab.approved.<project>` =
   * the version (`approvedKey`).
   */
  approved: "ab.approved",
  /** Build task root: who started it without the owner's approval (`plan start`, PRD D3): the caller's role. */
  startedBy: "ab.started-by",
  /**
   * The request whose PRD (`prd:<request>`) a task works from: set on build tasks at approval and
   * carried to the phases after; on an approval ask, the request PRD it asks about. Absent for the project's PRD.
   */
  request: "ab.request",
  /**
   * A closing review task (the project's or a request's): how its PRs merge, from the project's `merge`
   * setting when it started: `auto` (merge without asking the owner) or `owner` (ask the owner once).
   */
  merge: "ab.merge",
} as const
