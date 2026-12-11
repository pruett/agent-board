/**
 * The chain of command and its channels: who sits above whom, which channel each neighbouring
 * pair shares, and which verbs a role may use. Pure functions; nothing here touches the board.
 */
import { Option, Schema } from "effect"

/** Every role on the board, top to bottom. */
export const roles = ["owner", "orchestrator", "lead", "implementer", "reviewer", "researcher"] as const

/** A role: who a caller is speaking as. */
export const Role = Schema.Literals(roles)
export type Role = typeof Role.Type

/** The roles at the bottom of the chain; a lead assigns work to these. */
export const contributors = ["implementer", "reviewer", "researcher"] as const satisfies ReadonlyArray<Role>

/** A contributor role: implementer, reviewer or researcher. */
export type Contributor = (typeof contributors)[number]

/** Whether a role is one of the contributors. */
export const isContributor = (role: Role): role is Contributor => (contributors as ReadonlyArray<Role>).includes(role)

/** The verbs of the protocol that a role may or may not use. Reads (inbox, tree, thread) are open to all. */
export const verbs = ["request", "assign", "ask", "answer", "relay", "done", "fail", "wait", "cancel", "remember", "triage"] as const

/** One protocol verb. */
export const Verb = Schema.Literals(verbs)
export type Verb = typeof Verb.Type

/**
 * The owner's channel. Each thread the owner starts here is the orchestrator's task for it (VB
 * makes the thread itself a task), so the owner and the orchestrator talk in that one thread:
 * the orchestrator's questions and result are replies, and so are the owner's answers.
 */
export const mainChannel = "main"

/** The channel the orchestrator and a project's lead share. */
export const projectChannel = (project: string): string => `p/${project}`

/** The channel a project's lead and its contributors share. */
export const workChannel = (project: string): string => `p/${project}/work`

/** The channel holding the org's context entries (settings, notes, role descriptions). */
export const orgContextChannel = "context/org"

/** The channel holding one project's context entries. */
export const projectContextChannel = (project: string): string => `context/${project}`

/** The role one step up the chain; none for the owner. */
export const parentOf = (role: Role): Option.Option<Role> => {
  switch (role) {
    case "owner":
      return Option.none()
    case "orchestrator":
      return Option.some("owner")
    case "lead":
      return Option.some("orchestrator")
    default:
      return Option.some("lead")
  }
}

/** The roles one step down the chain; empty for a contributor. */
export const childrenOf = (role: Role): ReadonlyArray<Role> => {
  switch (role) {
    case "owner":
      return ["orchestrator"]
    case "orchestrator":
      return ["lead"]
    case "lead":
      return contributors
    default:
      return []
  }
}

/**
 * The channel where a role's tasks arrive: the one it shares with its parent (main, for the
 * orchestrator). None for the owner, and for a lead or contributor without a project.
 */
export const channelAbove = (role: Role, project?: string): Option.Option<string> => {
  switch (role) {
    case "owner":
      return Option.none()
    case "orchestrator":
      return Option.some(mainChannel)
    case "lead":
      return Option.fromNullishOr(project).pipe(Option.map(projectChannel))
    default:
      return Option.fromNullishOr(project).pipe(Option.map(workChannel))
  }
}

/**
 * The channel a role shares with its children, where it assigns work and answers questions.
 * None for a contributor, and for an orchestrator or lead without a project.
 */
export const channelBelow = (role: Role, project?: string): Option.Option<string> => {
  const child = childrenOf(role)[0]
  return child === undefined ? Option.none() : channelAbove(child, project)
}

/** The roles that run as agents: everyone but the owner. */
const agents: ReadonlyArray<Role> = ["orchestrator", "lead", ...contributors]

/** Which roles may use each verb. */
const allowed: Record<Verb, ReadonlyArray<Role>> = {
  // The orchestrator files a request for the owner, when the owner asks for work in its standing session.
  request: ["owner", "orchestrator"],
  assign: ["orchestrator", "lead"],
  ask: agents,
  answer: ["owner", "orchestrator", "lead"],
  // The orchestrator records an answer the owner gave in its standing session, as the owner's reply.
  relay: ["orchestrator"],
  done: agents,
  fail: agents,
  wait: ["orchestrator", "lead"],
  cancel: ["orchestrator", "lead"],
  // The orchestrator records what the owner wants from a request, before it assigns from it.
  triage: ["orchestrator"],
  remember: roles,
}

/**
 * Why a role may not use a verb; none when it may. The text is what the CLI prints. With `strict`
 * false (the `strict = false` setting, while exploring) no verb is refused for the role: the
 * per-role checks are off. Owner-only actions are not verbs and never relax (see `ownerOnlyRefusal`).
 */
export const refusal = (role: Role, verb: Verb, strict = true): Option.Option<string> => {
  if (!strict || allowed[verb].includes(role)) return Option.none()
  switch (verb) {
    case "request":
      return Option.some(`only the owner and the orchestrator request; ${a(role)} assigns or asks`)
    case "assign":
    case "cancel":
    case "wait":
      return Option.some(role === "owner" ? `the owner requests; the orchestrator ${verb}s` : `${a(role)} has no role below it`)
    case "answer":
      return Option.some(`${a(role)} has no role below it`)
    case "relay":
      return Option.some(role === "owner" ? "the owner answers; the orchestrator relays an answer the owner gave it" : "only the orchestrator relays the owner's answers")
    case "triage":
      return Option.some("only the orchestrator triages the owner's requests")
    default:
      return Option.some("the owner has no role above it")
  }
}

/** Whether a role may use a verb. */
export const mayUse = (role: Role, verb: Verb): boolean => Option.isNone(refusal(role, verb))

/** The verbs a role may use. */
export const allowedVerbs = (role: Role): ReadonlyArray<Verb> => verbs.filter((verb) => mayUse(role, verb))

/** "an implementer", "a lead". */
const a = (role: Role): string => (/^[aeiou]/.test(role) ? `an ${role}` : `a ${role}`)

/**
 * Why a role may not change context (settings, removals, role descriptions); none when it may. Any
 * role may remember. With `strict` false, any role may.
 */
export const contextRefusal = (role: Role, strict = true): Option.Option<string> =>
  strict && isContributor(role)
    ? Option.some(`${a(role)} remembers notes; the owner, the orchestrator or a lead changes context`)
    : Option.none()

/**
 * The actions only the owner may take, whatever `strict` says: approving a project's PRD (which
 * starts its build) and rewriting the org rules doc. An agent, or the orchestrator relaying for the
 * owner, is refused.
 */
export const ownerOnlyActions = ["approve", "rules update"] as const
export type OwnerOnlyAction = (typeof ownerOnlyActions)[number]

/** Why a role may not take an owner-only action; none for the owner. Never relaxed by `strict`. */
export const ownerOnlyRefusal = (role: Role, action: OwnerOnlyAction): Option.Option<string> =>
  role === "owner"
    ? Option.none()
    : Option.some(
      action === "approve"
        ? `only the owner approves a project, with the owner's own token; ${a(role)} asks for approval (ask --owner-call --approval)`
        : `only the owner rewrites the org rules doc; ${a(role)} adds to its Log with remember`,
    )
