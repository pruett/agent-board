/** The live feed: every change the owner may see, as a message. */
import { BoardChange, Read } from "@agent-board/protocol"
import { Effect, Schema, Stream } from "effect"
import { Message, Subscription } from "@agent-board/ui-runtime"

/** The messages Live sends; a component that lists it includes these cases in its own Message. */
export const liveCases = {
  BoardChanged: { change: BoardChange },
  /** The feed refused (a 4xx): live updates stopped, with the board's reason. */
  LiveFailed: { reason: Schema.String },
} as const

export const Msg = Message.make(liveCases)
export type Msg = Message.Type<typeof Msg>

export const Live = Subscription.make(
  "ui-app/Live",
  Stream.unwrap(Read.use((read) => Effect.succeed(read.watch()))).pipe(
    Stream.map((change): Msg => Msg.BoardChanged({ change })),
    Stream.catch((error) => Stream.make(Msg.LiveFailed({ reason: error.reason }))),
  ),
)

/** The project a channel belongs to: `p/<project>` and `p/<project>/work`; none for main and the rest. */
export const projectOf = (channel: string): string | undefined => {
  const match = /^p\/([^/]+)(?:\/work)?$/.exec(channel)
  return match?.[1]
}
