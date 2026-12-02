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
export const verbs = ["request", "assign", "ask", "answer", "done", "fail", "wait", "cancel", "remember"] as const

/** One protocol verb. */
export const Verb = Schema.Literals(verbs)
export type Verb = typeof Verb.Type

/**
 * The owner's channel: only the owner posts threads here, and only the orchestrator (its runner)
 * watches it. It reacts 👀 to each new thread, makes a task for it in the orchestrator's channel,
 * and replies with a link; the result and any question for the owner come back as replies.
 */
export const mainChannel = "main"

/** The orchestrator's own channel: one task per thread the owner starts in main. */
export const orchestratorChannel = "orchestrator"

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
 * The channel where a role's tasks arrive: the one it shares with its parent, and for the
 * orchestrator its own channel (the owner talks to it in main, by thread). None for the owner, and
 * for a lead or contributor without a project.
 */
export const channelAbove = (role: Role, project?: string): Option.Option<string> => {
  switch (role) {
    case "owner":
      return Option.none()
    case "orchestrator":
      return Option.some(orchestratorChannel)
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
  request: ["owner"],
  assign: ["orchestrator", "lead"],
  ask: agents,
  answer: ["owner", "orchestrator", "lead"],
  done: agents,
  fail: agents,
  wait: ["orchestrator", "lead"],
  cancel: ["orchestrator", "lead"],
  remember: roles,
}

/** Why a role may not use a verb; none when it may. The text is what the CLI prints. */
export const refusal = (role: Role, verb: Verb): Option.Option<string> => {
  if (allowed[verb].includes(role)) return Option.none()
  switch (verb) {
    case "request":
      return Option.some(`only the owner requests; ${a(role)} assigns or asks`)
    case "assign":
    case "cancel":
    case "wait":
      return Option.some(role === "owner" ? `the owner requests; the orchestrator ${verb}s` : `${a(role)} has no role below it`)
    case "answer":
      return Option.some(`${a(role)} has no role below it`)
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

/** Why a role may not change context (settings, removals, role descriptions); none when it may. Any role may remember. */
export const contextRefusal = (role: Role): Option.Option<string> =>
  isContributor(role) ? Option.some(`${a(role)} remembers notes; the owner, the orchestrator or a lead changes context`) : Option.none()

/** One of VB's permissions in a channel. */
export type Permission = "read" | "post" | "react" | "label" | "sync" | "manage"

/** What a token may do: VB channel pattern (`main`, `p/suppco`, `context/`) to its permissions, as `adapters/auth-token` takes `can`. */
export type Permissions = Readonly<Record<string, ReadonlyArray<Permission>>>

const write: ReadonlyArray<Permission> = ["read", "post", "label"]
const talk: ReadonlyArray<Permission> = ["read", "post", "react", "label"]
const manage: ReadonlyArray<Permission> = ["read", "post", "label", "manage"]
const read: ReadonlyArray<Permission> = ["read"]

/**
 * The VB permissions a role's token needs, for the projects it serves, and nothing wider:
 * - owner: post and react in main (threads and replies to the orchestrator), read the
 *   orchestrator's channel and every project, write context.
 * - orchestrator: post, react and label in main (👀, the link to its task, results and questions
 *   as replies), manage in its own channel and in each project's channel (it parks its tasks on
 *   its leads' and a lead's question on its own), read each work channel, write context.
 * - lead: manage in its project's channel (it parks the orchestrator's task on its contributors')
 *   and in the work channel (it parks a contributor's question on its own question upward), read
 *   org context, write its project's context.
 * - contributor: write in the work channel, read org context, write its project's context (remember).
 */
export const permissions = (role: Role, projects: ReadonlyArray<string> = []): Permissions => {
  const out: Record<string, ReadonlyArray<Permission>> = {}
  switch (role) {
    case "owner":
      out[mainChannel] = talk
      out[orchestratorChannel] = read
      out["p/"] = read
      out["context/"] = write
      break
    case "orchestrator":
      out[mainChannel] = talk
      out[orchestratorChannel] = manage
      for (const p of projects) {
        out[projectChannel(p)] = manage
        out[workChannel(p)] = read
      }
      out["context/"] = write
      break
    case "lead":
      for (const p of projects) {
        out[projectChannel(p)] = manage
        out[workChannel(p)] = manage
        out[projectContextChannel(p)] = write
      }
      out[orgContextChannel] = read
      break
    default:
      for (const p of projects) {
        out[workChannel(p)] = write
        out[projectContextChannel(p)] = write
      }
      out[orgContextChannel] = read
  }
  return out
}
