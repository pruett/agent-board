import { Deferred, Effect, Stream } from "effect"
import type { Host, HostEvent, Node, RenderInfo } from "@agent-board/ui-runtime"

/**
 * Contract E on the core's side: trees (with the count of events processed) and titles go out as JSON
 * lines; events and stop come in.
 * This file is a host, so it is the one place in the core that touches Bun's stdin and stdout.
 */

/** Lines of UTF-8 text from a byte stream; a partial last line is kept until its newline or the end. */
export async function* lines(input: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let buffered = ""
  for await (const chunk of input) {
    buffered += decoder.decode(chunk, { stream: true })
    let at: number
    while ((at = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, at).replace(/\r$/, "")
      buffered = buffered.slice(at + 1)
      if (line.trim() !== "") yield line
    }
  }
  buffered += decoder.decode()
  if (buffered.trim() !== "") yield buffered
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
type Incoming = { readonly t: "event"; readonly handler: string; readonly payload?: unknown } | { readonly t: "stop" }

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
    const send = (message: unknown) => Effect.sync(() => write(JSON.stringify(message)))
    const host: Host = {
      mount: (dispatch) =>
        Stream.fromAsyncIterable(input, (cause) => cause).pipe(
          Stream.runForEach((line) =>
            Effect.sync(() => {
              let message: Incoming
              try {
                message = JSON.parse(line) as Incoming
              } catch (error) {
                // Never echo the line: a malformed config line would put the token in the log.
                return Effect.logWarning(`PipeHost: not JSON (${line.length} characters): ${parseError(error)}`)
              }
              if (message.t === "stop") return Deferred.succeed(stop, undefined)
              if (message.t === "event") dispatch({ handler: message.handler, payload: message.payload } as HostEvent)
              return Effect.void
            }).pipe(Effect.flatten)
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
  let value: unknown
  try {
    value = JSON.parse(first.value)
  } catch (error) {
    return exit(`the config line is not JSON (${first.value.length} characters): ${parseError(error)}`)
  }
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
