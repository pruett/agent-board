import { Deferred, Effect, Schema, Stream } from "effect"
import * as Ndjson from "effect/encoding/Ndjson"
import type { Host, HostEvent, Node, RenderInfo } from "@agent-board/ui-runtime"

/**
 * Contract E on the core's side: trees (with the count of events processed) and titles go out as JSON
 * lines; events and stop come in.
 * This file is a host, so it is the one place in the core that touches Bun's stdin and stdout.
 */

/**
 * Lines of UTF-8 text from a byte stream, split on "\n" only, with one trailing "\r" stripped; a bare "\r"
 * inside a line stays in it (JSON allows it as whitespace). A partial last line is kept until its newline
 * or the end, and blank lines are dropped.
 */
export async function* lines(input: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  let buffered = ""
  const complete = (text: string): Array<string> => {
    buffered += text
    const parts = buffered.split("\n")
    buffered = parts.pop()!
    return parts.map((line) => line.replace(/\r$/, ""))
  }
  yield* Stream.fromAsyncIterable(input, (cause) => cause).pipe(
    Stream.decodeText(),
    Stream.map(complete),
    Stream.concat(Stream.suspend(() => Stream.make([buffered]))),
    Stream.flattenIterable,
    Stream.filter((line) => line.trim() !== ""),
    Stream.toAsyncIterable
  )
}

/**
 * A JSON parse error without any of the input: the error's name and, where the engine reports one,
 * the position. Engines quote the offending text in the message, so the message itself is never logged.
 */
export const parseError = (error: unknown): string => {
  const name = error instanceof Error ? error.name : "Error"
  const at = error instanceof Error ? /position (\d+)/.exec(error.message)?.[1] : undefined
  return at === undefined ? name : `${name} at position ${at}`
}

/** What the app sends after the config line. */
const Incoming = Schema.Union([
  Schema.Struct({ t: Schema.Literal("event"), handler: Schema.String, payload: Schema.optional(Schema.Unknown) }),
  Schema.Struct({ t: Schema.Literal("stop") })
])

/** What the core sends: the tree with the count of events processed, and the window title. */
const Outgoing = Schema.Union([
  Schema.Struct({ t: Schema.Literal("render"), tree: Schema.Unknown, processed: Schema.Number }),
  Schema.Struct({ t: Schema.Literal("title"), text: Schema.String })
])

/**
 * Decodes one line as a message of `schema`: JSON first, then the schema. The failure says what was wrong
 * and never holds the line: a malformed config line would put the token in the log.
 */
const decodeLine = <S extends Schema.Constraint>(schema: S, line: string): Effect.Effect<S["Type"], string, S["DecodingServices"]> =>
  Effect.try({ try: () => JSON.parse(line) as unknown, catch: (error) => `not JSON (${line.length} characters): ${parseError(error)}` }).pipe(
    Effect.flatMap((value) =>
      Schema.decodeUnknownEffect(schema)(value).pipe(
        Effect.mapError(() => `not a message of the expected shape (${line.length} characters)`)
      )
    )
  )

/** One outgoing message as a line, without its newline. */
const encodeLine = (message: typeof Outgoing["Type"]): Effect.Effect<string> =>
  Stream.make(message).pipe(
    Stream.pipeThroughChannel(Ndjson.encodeSchemaString(Outgoing)()),
    Stream.runHead,
    Effect.map((framed) => (framed._tag === "Some" ? framed.value : "").replace(/\n$/, "")),
    Effect.orDie
  )

export interface PipeHost {
  readonly host: Host
  /** Writes `{ t: "title", text }`. */
  readonly title: (text: string) => Effect.Effect<void>
  /** Completes on `{ t: "stop" }` or when stdin ends. */
  readonly stopped: Effect.Effect<void>
}

/**
 * A host over the lines left after the config line and a line writer.
 * Events read before mount (there are none in practice: the app only sends events for trees it drew) are dropped.
 */
export const make = (input: AsyncIterable<string>, write: (line: string) => void): Effect.Effect<PipeHost> =>
  Effect.sync(() => {
    const stop = Deferred.makeUnsafe<void>()
    const send = (message: typeof Outgoing["Type"]) => encodeLine(message).pipe(Effect.flatMap((line) => Effect.sync(() => write(line))))
    const host: Host = {
      mount: (dispatch) =>
        Stream.fromAsyncIterable(input, (cause) => cause).pipe(
          Stream.runForEach((line) =>
            decodeLine(Incoming, line).pipe(
              Effect.matchEffect({
                // Never echo the line: a malformed config line would put the token in the log.
                onFailure: (problem) => Effect.logWarning(`PipeHost: ${problem}`),
                onSuccess: (message) => {
                  if (message.t === "stop") return Deferred.succeed(stop, undefined)
                  dispatch({ handler: message.handler, payload: message.payload } as HostEvent)
                  return Effect.void
                }
              })
            )
          ),
          Effect.catchCause((cause) => Effect.logError("PipeHost: stdin failed", cause)),
          Effect.ensuring(Deferred.succeed(stop, undefined)),
          Effect.forkScoped,
          Effect.as({ render: (tree: Node, info: RenderInfo) => send({ t: "render", tree, processed: info.processed }) })
        )
    }
    return { host, title: (text) => send({ t: "title", text }), stopped: Deferred.await(stop) }
  })

/** Contract D on the Mac: the first line's UiConfig. */
export interface UiConfigLine {
  readonly boardUrl: string
  readonly token: string
  readonly machine: string
  readonly projects: ReadonlyArray<string>
}

/** Ends the core with a message on stderr; the message never holds input. */
const exit = (message: string): never => {
  process.stderr.write(`agent-board-core: ${message}\n`)
  process.exit(1)
}

/**
 * The first line, which must be `{ t: "config", ... }`. Exits 0 when stdin ends first (the app quit
 * before starting us), 1 when the line is not a config line. Diagnostics name what was wrong, never the
 * line's content: it holds the token.
 */
export const readConfig = async (input: AsyncIterator<string>): Promise<UiConfigLine> => {
  const first = await input.next()
  if (first.done) process.exit(0)
  const value: unknown = await Effect.runPromise(
    decodeLine(Schema.Unknown, first.value).pipe(Effect.catch((problem) => Effect.sync(() => exit(`the config line is ${problem}`))))
  )
  const record = typeof value === "object" && value !== null ? value as Record<string, unknown> : {}
  if (record.t !== "config") {
    const t = typeof record.t === "string" && /^[a-z]{1,16}$/.test(record.t) ? `"${record.t}"` : "something else"
    return exit(`expected a config line, got ${t}`)
  }
  const strings = ["boardUrl", "token", "machine"] as const
  for (const key of strings) if (typeof record[key] !== "string") exit(`the config line has no ${key}`)
  const projects = Array.isArray(record.projects) ? record.projects.filter((p): p is string => typeof p === "string") : []
  return { boardUrl: record.boardUrl as string, token: record.token as string, machine: record.machine as string, projects }
}
