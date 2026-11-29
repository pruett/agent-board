/**
 * Classifies the owner's posts with TypeSafe's Jev: one request asks what the owner wants (intent)
 * and which project the post is about. Jev makes the judgments; `decide` turns its answers into the
 * labels the orchestrator reads (`msg=owner intent=… [project=…]`).
 */
import { Config, Context, Effect, flow, Layer, Schedule, Schema } from "effect"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http"
import { classifierQuestions, Intent, intentCriteria, type Message } from "./messages.ts"

/** Pinned, so a new Jev release changes answers only when we choose it. */
export const model = "jev-1.14.0"
export const apiUrl = "https://api.typesafe.ai"

/** Above `yes` the post is about a project; below it, the orchestrator decides (no project, new, or unsure). */
export const thresholds = { yes: 0.7 } as const

/** What the organization is, for the model: facts it can't know from one post. */
const organization =
  "The owner runs a group of AI agents. The owner posts in hq, where the orchestrator reads every post. " +
  "Each project has a lead who plans its work."

/** One owner post to classify, and the projects it might be about (name → what the project is). */
export interface OwnerPost {
  readonly text: string
  readonly projects: Readonly<Record<string, string>>
}

/** The request body: the state Jev reads and the questions it answers. */
export const request = (post: OwnerPost) => {
  const hasProjects = Object.keys(post.projects).length > 0
  return {
    model,
    state: {
      organization,
      author: "the owner",
      message: post.text,
      ...(hasProjects ? { projects: post.projects } : {}),
    },
    questions: {
      intent: { type: "choice", instructions: classifierQuestions.intent, criteria: intentCriteria },
      ...(hasProjects
        ? {
          aboutProject: { type: "noul", ...classifierQuestions.aboutProject },
          // Each project's description is in `projects`; the option names alone point at it.
          project: {
            type: "choice",
            instructions: classifierQuestions.project,
            criteria: Object.fromEntries(Object.keys(post.projects).map((name) => [name, null])),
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
  intent: Schema.Struct({ ...ChoiceAnswer.fields, choice: Intent }),
  aboutProject: Schema.optionalKey(NoulAnswer),
  project: Schema.optionalKey(ChoiceAnswer),
})
export type Answers = typeof Answers.Type

const Response = Schema.Struct({ model: Schema.String, answers: Answers })

/** The owner message to label, and Jev's answers for the record. */
export interface Classified {
  readonly message: Extract<Message, { msg: "owner" }>
  readonly answers: Answers
}

/** The decision, in code: the top intent, and the top project only when Jev says the post is about one. */
export const decide = (answers: Answers): Classified["message"] => {
  const about = answers.aboutProject?.noul ?? 0
  return about > thresholds.yes && answers.project !== undefined
    ? { msg: "owner", intent: answers.intent.choice, project: answers.project.choice }
    : { msg: "owner", intent: answers.intent.choice }
}

export class ClassifierError extends Schema.TaggedError<ClassifierError>()("ClassifierError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** TypeSafe's "overloaded" status, worth a retry like the usual transient ones. */
const isOverloaded = (error: unknown) =>
  HttpClientError.isHttpClientError(error) && error.reason._tag === "StatusCodeError" && error.reason.response.status === 529

export class Classifier extends Context.Service<Classifier, {
  readonly classify: (post: OwnerPost) => Effect.Effect<Classified, ClassifierError>
}>()("@board/messages/Classifier") {
  /** Needs an HttpClient; reads `TYPESAFE_API_KEY`. */
  static readonly layerNoDeps = Layer.effect(
    Classifier,
    Effect.gen(function*() {
      const key = yield* Config.Redacted("TYPESAFE_API_KEY")
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(flow(
          HttpClientRequest.prependUrl(apiUrl),
          HttpClientRequest.acceptJson,
          HttpClientRequest.bearerToken(key),
        )),
        HttpClient.filterStatusOk,
        HttpClient.retryTransient({ schedule: Schedule.exponential(250), times: 3, while: isOverloaded }),
      )

      const classify = Effect.fn("Classifier.classify")(function*(post: OwnerPost) {
        const response = yield* HttpClientRequest.post("/v1/systemone").pipe(
          HttpClientRequest.bodyJsonUnsafe(request(post)),
          client.execute,
          Effect.flatMap(HttpClientResponse.schemaBodyJson(Response)),
          // A failed call is an error, never an answer: the orchestrator then reads the post unclassified.
          Effect.mapError((cause) => new ClassifierError({ message: `Jev request failed: ${String(cause)}`, cause })),
        )
        return { message: decide(response.answers), answers: response.answers }
      })

      return Classifier.of({ classify })
    }),
  )

  static readonly layer = Classifier.layerNoDeps.pipe(Layer.provide(FetchHttpClient.layer))
}
