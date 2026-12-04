/**
 * What the owner wants from one request, as the orchestrator records it with `triage`. A schema, so
 * the orchestrator's record either fits or is refused with the reason; the label it writes then
 * decides which verbs the orchestrator may use on that request (see `assignable`). A classifier
 * (Jev) may propose an intent first; the orchestrator confirms or corrects it.
 */
import { Context, type Effect, type Option, Schema } from "effect"

/** Every intent, in the order shown to the orchestrator and to a classifier. */
export const intentKinds = ["question", "work", "change", "rule", "close", "unclear"] as const

/** One intent. */
export const IntentKind = Schema.Literals(intentKinds)
export type IntentKind = typeof IntentKind.Type

/**
 * What each intent means: the one wording the role text, the CLI's help and a classifier's criteria
 * all use, so they never drift apart.
 */
export const intentMeaning: Record<IntentKind, string> = {
  question: "The owner wants an answer, such as a status or how something works; nothing is to be built or changed.",
  work: "The owner wants new work done: something built, fixed, researched or written.",
  change: "The owner changes, redirects, hurries or stops work that is already under way.",
  rule: "The owner states a standing instruction for later work, such as how to name branches or what always needs a review.",
  close: "The owner says a project is finished or should be shut down.",
  unclear: "The message does not say what the owner wants, even to a careful reader.",
}

/** The intents the orchestrator may assign a lead from, in a project the intent names. */
export const assignable: ReadonlyArray<IntentKind> = ["work", "change"]

const Summary = Schema.String.check(
  Schema.isMinLength(1, { message: "say in one line what the owner wants" }),
  Schema.isMaxLength(200, { message: "keep the summary to one line of at most 200 characters" }),
)

const Projects = Schema.Array(
  Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/, { message: "a project name is lowercase letters, digits and -" })),
).check(Schema.isMinLength(1, { message: "name at least one project" }))

/** The orchestrator's record of one request: the intent, a one-line summary, and the projects it touches. */
export const Intent = Schema.Union([
  Schema.Struct({ intent: Schema.Literal("question"), summary: Summary }),
  Schema.Struct({ intent: Schema.Literal("work"), summary: Summary, projects: Projects }),
  Schema.Struct({ intent: Schema.Literal("change"), summary: Summary, projects: Projects }),
  Schema.Struct({ intent: Schema.Literal("rule"), summary: Summary }),
  Schema.Struct({ intent: Schema.Literal("close"), summary: Summary, projects: Projects }),
  Schema.Struct({ intent: Schema.Literal("unclear"), summary: Summary }),
])
export type Intent = typeof Intent.Type

/** An Intent from its JSON text; unknown keys are refused, so a typo (`project` for `projects`) says so. */
export const decodeIntentJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Intent), { onExcessProperty: "error" })

/** The projects an intent names; none for those that name none. */
export const projectsOf = (intent: Intent): ReadonlyArray<string> => ("projects" in intent ? intent.projects : [])

/** One line for the thread: `triage: work · api, web — Per-key rate limits`. */
export const intentLine = (intent: Intent): string => {
  const projects = projectsOf(intent)
  return `triage: ${intent.intent}${projects.length > 0 ? ` · ${projects.join(", ")}` : ""} — ${intent.summary}`
}

/** A classifier's guess at a request's intent: its top intent, how likely it is, and the project when it is sure of one. */
export interface Proposal {
  readonly intent: IntentKind
  /** The probability of `intent`, from 0 to 1. */
  readonly probability: number
  readonly project: Option.Option<string>
}

/** The `ab.intent.proposed` value: `work 0.91` or `work 0.91 api`. */
export const proposalValue = (p: Proposal): string =>
  [p.intent, p.probability.toFixed(2), ...(p.project._tag === "Some" ? [p.project.value] : [])].join(" ")

/** The line the intake posts in the owner's thread, which the orchestrator reads in its prompt. */
export const proposalLine = (p: Proposal): string =>
  `proposed intent: ${p.intent} (p ${p.probability.toFixed(2)})${p.project._tag === "Some" ? `, project ${p.project.value}` : ""}. ` +
  "A classifier's guess: confirm or correct it with `agent-board triage`."

/**
 * Proposes an intent for a new request of the owner's, before the orchestrator reads it. Optional:
 * without one, the intake takes requests in as before. Never fails: a classifier that cannot answer
 * proposes nothing, and the orchestrator triages unaided.
 */
export class Classifier extends Context.Service<Classifier, {
  propose(text: string): Effect.Effect<Option.Option<Proposal>>
}>()("@agent-board/protocol/Classifier") {}
