/**
 * What the owner wants from one request, as the orchestrator records it with `triage`. A schema, so
 * the orchestrator's record either fits or is refused with the reason; the label it writes then
 * decides which verbs the orchestrator may use on that request (see `assignable`). A classifier
 * (Jev) may propose an intent first; the orchestrator confirms or corrects it.
 */
import { Context, type Effect, Option, Schema } from "effect"
import intentsFile from "../intents.toml" with { type: "toml" }

/** Every intent, in the order shown to the orchestrator and to a classifier. `intents.toml` defines each. */
export const intentKinds = ["question", "work", "change", "rule", "close", "unclear"] as const

/** One intent. */
export const IntentKind = Schema.Literals(intentKinds)
export type IntentKind = typeof IntentKind.Type

/** One intent's entry in `intents.toml`: what it means, where it goes, what the plan does with it. */
export const IntentEntry = Schema.Struct({
  /** What the intent means: Jev's criteria and the CLI's help. */
  meaning: Schema.String,
  /** Where a request with this intent goes. */
  goes_to: Schema.String,
  /** What the plan session does with it; empty when the plan prompt itself says. */
  do: Schema.String,
})
export type IntentEntry = typeof IntentEntry.Type

/** `intents.toml`: one entry per intent, every intent present. */
export const IntentsFile = Schema.Struct(
  Object.fromEntries(intentKinds.map((k) => [k, IntentEntry])) as { readonly [K in IntentKind]: typeof IntentEntry },
)
export type IntentsFile = typeof IntentsFile.Type

/** The shipped intents, from `packages/protocol/intents.toml`; a malformed file fails at load. */
export const builtInIntents: IntentsFile = Schema.decodeUnknownSync(IntentsFile)(intentsFile)

/**
 * What each intent means: the one wording the role text, the CLI's help and a classifier's criteria
 * all use, so they never drift apart. From `intents.toml`.
 */
export const intentMeaning: Record<IntentKind, string> = Object.fromEntries(
  intentKinds.map((k) => [k, builtInIntents[k].meaning]),
) as Record<IntentKind, string>

/**
 * What each intent means in these intents (the machine's `intents.toml` over the shipped one, as the
 * CLI loads it); the shipped meanings when none are given. Jev's criteria and `triage --schema` read
 * this, so a machine's intents.toml changes both.
 */
export const meaningsOf = (intents: IntentsFile | undefined): Record<IntentKind, string> =>
  intents === undefined
    ? intentMeaning
    : Object.fromEntries(intentKinds.map((k) => [k, intents[k].meaning])) as Record<IntentKind, string>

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

/** The line the take-in watch posts in the owner's thread, which the orchestrator reads in its prompt. */
export const proposalLine = (p: Proposal): string =>
  `proposed intent: ${p.intent} (p ${p.probability.toFixed(2)})${p.project._tag === "Some" ? `, project ${p.project.value}` : ""}. ` +
  "A classifier's guess: confirm or correct it with `agent-board triage`."

/** The proposal in a line `proposalLine` wrote, or none when the text is not one. */
export const parseProposalLine = (text: string): Option.Option<Proposal> => {
  const m = /^proposed intent: ([a-z]+) \(p ([0-9.]+)\)(?:, project ([a-z0-9][a-z0-9-]*))?\./.exec(text.trim())
  if (m === null || !(intentKinds as ReadonlyArray<string>).includes(m[1]!)) return Option.none()
  return Option.some({
    intent: m[1] as IntentKind,
    probability: Number(m[2]),
    project: Option.fromNullishOr(m[3]),
  })
}

/**
 * Proposes an intent for a new request of the owner's, before the orchestrator reads it. Optional:
 * without one, the take-in watch takes requests in as before. Never fails: a classifier that cannot answer
 * proposes nothing, and the orchestrator triages unaided.
 */
export class Classifier extends Context.Service<Classifier, {
  propose(text: string): Effect.Effect<Option.Option<Proposal>>
}>()("@agent-board/protocol/Classifier") {}
