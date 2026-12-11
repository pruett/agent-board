/**
 * The intake's classifier: TypeSafe's Jev proposes what the owner wants from a new request. Jev
 * makes the judgments (which intent, whether the request is about a known project, which one);
 * `decide` turns them into a proposal. The orchestrator confirms or corrects it with `triage`, so a
 * wrong guess costs a line in the thread, never an action.
 */
import { Cause, Effect, flow, Layer, Option, Redacted, Schedule, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"
import {
  Classifier,
  Entries,
  IntentKind,
  intentKinds,
  intentMeaning,
  type OpenProject,
  openProject,
  projectLine,
  type Proposal,
} from "@agent-board/protocol"

/** Pinned, so a new Jev release changes answers only when we choose it. */
export const model = "jev-1.14.0"
export const apiUrl = "https://api.typesafe.ai"

/** Above this, Jev's "is it about one of the projects" counts as yes and the project is proposed. */
export const aboutProjectYes = 0.7

/** What Jev can't know from one message. */
const organization =
  "The owner runs a group of AI agents. Each message the owner posts goes to the orchestrator, which hands work " +
  "to one lead per project. `projects` lists the projects that exist now, one per line as " +
  "`name: goal · ticket id` from the project's PRD, or the name alone when it has none."

/**
 * The request body: the state Jev reads and the questions it answers. All wording lives here and in
 * the intents' meanings: `meanings`, from the loaded intents.toml (the machine's over the shipped
 * one; `meaningsOf`), the shipped ones when left out. Each open project is a line, `name: <PRD goal>
 * · <ticket id>` (the name alone without a PRD); a bare name is a project without one.
 */
export const request = (
  text: string,
  open: ReadonlyArray<OpenProject | string>,
  meanings: Readonly<Record<IntentKind, string>> = intentMeaning,
) => {
  const all = open.map((p): OpenProject => (typeof p === "string" ? { name: p } : p))
  const projects = all.map((p) => p.name)
  return {
    model,
    state: {
      organization,
      message: text,
      ...(all.length > 0 ? { projects: all.map(projectLine) } : {}),
    },
    questions: {
      intent: {
        type: "choice",
        instructions: "What does the owner want from `message`?",
        criteria: Object.fromEntries(intentKinds.map((k) => [k, meanings[k]])),
      },
      // Asked speculatively; code reads `project` only when this says yes.
      ...(projects.length > 0
        ? {
          aboutProject: {
            type: "noul",
            instructions: "Is `message` about one of the projects in `projects`?",
            criteria: {
              true: "The message names one of the projects, or plainly means its work",
              false: "The message names no project in `projects`, or is about something new",
            },
          },
          project: {
            type: "choice",
            instructions: "Which project in `projects` (named before its colon) is `message` about?",
            criteria: Object.fromEntries(projects.map((p) => [p, null])),
          },
        }
        : {}),
    },
  }
}

const ChoiceAnswer = Schema.Struct({
  type: Schema.tag("choice"),
  choice: Schema.String,
  probabilities: Schema.Record(Schema.String, Schema.Number),
})
const NoulAnswer = Schema.Struct({ type: Schema.tag("noul"), noul: Schema.Number })

export const Answers = Schema.Struct({
  intent: Schema.Struct({ ...ChoiceAnswer.fields, choice: IntentKind }),
  aboutProject: Schema.optionalKey(NoulAnswer),
  project: Schema.optionalKey(ChoiceAnswer),
})
export type Answers = typeof Answers.Type

const Response = Schema.Struct({ answers: Answers })

/** The decision, in code: the top intent and its probability; a project only when Jev says the message is about one. */
export const decide = (answers: Answers): Proposal => ({
  intent: answers.intent.choice,
  probability: answers.intent.probabilities[answers.intent.choice] ?? 0,
  project: (answers.aboutProject?.noul ?? 0) > aboutProjectYes && answers.project !== undefined
    ? Option.some(answers.project.choice)
    : Option.none(),
})

/** TypeSafe's "overloaded" status, worth a retry like the usual transient ones. */
const isOverloaded = (error: unknown) =>
  HttpClientError.isHttpClientError(error) && error.reason._tag === "StatusCodeError" && error.reason.response.status === 529

/**
 * Jev as the intake's classifier. `projects` lists the open projects when a request comes in, each
 * with its PRD's goal and ticket id when it has a PRD (`openProjects`). `meanings` gives the intents'
 * meanings for each call, read again each time so an edit to intents.toml applies to the next
 * request; the shipped meanings when left out.
 * A failed call proposes nothing and is logged: it is never read as an answer.
 */
export const jevClassifier = (options: {
  readonly key: Redacted.Redacted<string>
  readonly projects: Effect.Effect<ReadonlyArray<OpenProject | string>>
  readonly meanings?: Effect.Effect<Readonly<Record<IntentKind, string>>>
}): Layer.Layer<Classifier> =>
  Layer.effect(
    Classifier,
    Effect.gen(function*() {
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(flow(
          HttpClientRequest.prependUrl(apiUrl),
          HttpClientRequest.acceptJson,
          HttpClientRequest.bearerToken(options.key),
        )),
        HttpClient.filterStatusOk,
        HttpClient.retryTransient({ schedule: Schedule.exponential(250), times: 3, while: isOverloaded }),
      )
      const propose = (text: string) =>
        Effect.gen(function*() {
          const projects = yield* options.projects
          const meanings = options.meanings === undefined ? intentMeaning : yield* options.meanings
          const response = yield* HttpClientRequest.post("/v1/systemone").pipe(
            HttpClientRequest.bodyJsonUnsafe(request(text, projects, meanings)),
            client.execute,
            Effect.flatMap(HttpClientResponse.schemaBodyJson(Response)),
          )
          return Option.some(decide(response.answers))
        }).pipe(
          Effect.tap((p) => Effect.logInfo("proposed").pipe(Effect.annotateLogs({ intent: Option.getOrThrow(p).intent }))),
          Effect.catchCause((cause) =>
            Effect.logWarning("Jev proposed nothing", {
              reason: Cause.pretty(cause).split(Redacted.value(options.key)).join("[redacted]"),
            }).pipe(Effect.as(Option.none<Proposal>()))
          ),
        )
      return Classifier.of({ propose })
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer))

/** Every open project with its PRD's goal and ticket id; a project whose PRD can't be read is its name alone. */
export const openProjects = Entries.use((e) =>
  e.projects().pipe(
    Effect.flatMap((names) =>
      Effect.forEach(names, (name) =>
        e.doc({ project: name }).pipe(
          Effect.map((d) => openProject(name, d.text)),
          Effect.orElseSucceed((): OpenProject => ({ name })),
        ))
    ),
  )
)
