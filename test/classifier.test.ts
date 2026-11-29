import { describe, expect, test } from "bun:test"
import { ConfigProvider, Effect, Exit, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { type Answers, Classifier, decide, request } from "@board/messages"

const projects = { fleet2: "Fleet v2: runs the agent organization on the board", lumen: "Lumen: the mock product site" }

const intent = (choice: Answers["intent"]["choice"]): Answers["intent"] => ({ type: "choice", choice, probabilities: { [choice]: 1 } })
const project = (choice: string) => ({ type: "choice" as const, choice, probabilities: { [choice]: 1 } })

describe("request", () => {
  test("asks the intent, and the project questions only when there are projects", () => {
    const withProjects = request({ text: "add dark mode to fleet2", projects })
    expect(Object.keys(withProjects.questions)).toEqual(["intent", "aboutProject", "project"])
    expect(withProjects.state).toMatchObject({ message: "add dark mode to fleet2", projects })
    expect((withProjects.questions as any).project.criteria).toEqual({ fleet2: null, lumen: null })

    const none = request({ text: "hello", projects: {} })
    expect(Object.keys(none.questions)).toEqual(["intent"])
    expect("projects" in none.state).toBe(false)
  })
})

describe("decide", () => {
  test("the project is labeled only when Jev says the post is about one", () => {
    const about = (noul: number): Answers => ({ intent: intent("goal"), aboutProject: { type: "noul", noul }, project: project("fleet2") })
    expect(decide(about(0.95))).toEqual({ msg: "owner", intent: "goal", project: "fleet2" })
    // Unsure or no: the orchestrator decides.
    expect(decide(about(0.5))).toEqual({ msg: "owner", intent: "goal" })
    expect(decide(about(0.1))).toEqual({ msg: "owner", intent: "goal" })
    expect(decide({ intent: intent("note") })).toEqual({ msg: "owner", intent: "note" })
  })
})

/** A Classifier whose HTTP calls go to `reply`, recording each request. */
const classifierWith = (reply: (body: any) => Response) => {
  const seen: Array<{ url: string; auth: string | undefined; body: any }> = []
  const client = HttpClient.make((req) =>
    Effect.sync(() => {
      const body = JSON.parse(new TextDecoder().decode((req.body as any).body))
      seen.push({ url: req.url, auth: req.headers["authorization"], body })
      return HttpClientResponse.fromWeb(req, reply(body))
    })
  )
  const layer = Classifier.layerNoDeps.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provide(Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({ TYPESAFE_API_KEY: "test-key" }))),
  )
  const classify = (text: string) =>
    Effect.runPromiseExit(Effect.gen(function*() {
      return yield* (yield* Classifier).classify({ text, projects })
    }).pipe(Effect.provide(layer)))
  return { seen, classify }
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })

describe("Classifier", () => {
  test("sends one request and labels the post from the answers", async () => {
    const { seen, classify } = classifierWith(() =>
      json({
        model: "jev-1.14.0",
        answers: { intent: intent("change"), aboutProject: { type: "noul", noul: 0.9 }, project: project("lumen") },
        usage: { input_tokens: 300, output_tokens: 30 },
      })
    )
    const exit = await classify("pause the lumen redesign")
    expect(Exit.isSuccess(exit) && exit.value.message).toEqual({ msg: "owner", intent: "change", project: "lumen" })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe("https://api.typesafe.ai/v1/systemone")
    expect(seen[0]!.auth).toBe("Bearer test-key")
    expect(seen[0]!.body.model).toBe("jev-1.14.0")
  })

  test("a failed call or an answer outside the intents is an error, never a guess", async () => {
    expect(Exit.isFailure(await classifierWith(() => json({ detail: "bad" }, 400)).classify("x"))).toBe(true)
    const odd = classifierWith(() => json({ model: "jev-1.14.0", answers: { intent: { type: "choice", choice: "gossip", probabilities: {} } } }))
    expect(Exit.isFailure(await odd.classify("x"))).toBe(true)
  })
})
