import { Deferred, Effect, Stream } from "effect"
import type { Host, HostEvent, Node } from "@agent-board/ui-runtime"

/**
 * Contract E on the core's side: trees and titles go out as JSON lines; events and stop come in.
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
              } catch {
                return Effect.logWarning(`PipeHost: not JSON: ${line.slice(0, 200)}`)
              }
              if (message.t === "stop") return Deferred.succeed(stop, undefined)
              if (message.t === "event") dispatch({ handler: message.handler, payload: message.payload } as HostEvent)
              return Effect.void
            }).pipe(Effect.flatten)
          ),
          Effect.catchCause((cause) => Effect.logError("PipeHost: stdin failed", cause)),
          Effect.ensuring(Deferred.succeed(stop, undefined)),
          Effect.forkScoped,
          Effect.as({ render: (tree: Node) => send({ t: "render", tree }) })
        )
    }
    return { host, title: (text) => send({ t: "title", text }), stopped: Deferred.await(stop) }
  })
