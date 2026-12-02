/**
 * The live feed: every change the owner may see, as messages. Changes that arrive together come as one
 * BoardChanged, so a burst costs one refetch per affected query instead of one per change.
 */
import { BoardChange, Read } from "@agent-board/protocol"
import { Effect, Schema, Stream } from "effect"
import { Message, Subscription } from "@agent-board/ui-runtime"

/** The messages Live sends; a component that lists it includes these cases in its own Message. */
export const liveCases = {
  /** The changes that arrived together, oldest first. */
  BoardChanged: { changes: Schema.NonEmptyArray(BoardChange) },
  /** The feed refused (a 4xx): live updates stopped, with the board's reason. */
  LiveFailed: { reason: Schema.String },
} as const

export const Msg = Message.make(liveCases)
export type Msg = Message.Type<typeof Msg>

export const Live = Subscription.make(
  "ui-app/Live",
  Stream.unwrap(Read.use((read) => Effect.succeed(read.watch()))).pipe(
    Stream.chunks,
    Stream.map((changes): Msg => Msg.BoardChanged({ changes })),
    Stream.catch((error) => Stream.make(Msg.LiveFailed({ reason: error.reason }))),
  ),
)

/** The project a channel belongs to: `p/<project>` and `p/<project>/work`; none for main and the rest. */
export const projectOf = (channel: string): string | undefined => {
  const match = /^p\/([^/]+)(?:\/work)?$/.exec(channel)
  return match?.[1]
}
