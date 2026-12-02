/** The owner's two verbs as Commands. Each ends in a message; a failure becomes SendFailed with the reason, never a defect. */
import { Talk, TaskId, TaskRef } from "@agent-board/protocol"
import { Cause, Effect, Schema } from "effect"
import { Command, Message } from "@agent-board/ui-runtime"

/** The messages the send commands end in; a component that runs them includes these cases in its own Message. */
export const sendCases = {
  RequestSent: { ref: TaskRef },
  AnswerSent: { ask: TaskId },
  SendFailed: { reason: Schema.String },
} as const

export const Msg = Message.make(sendCases)
export type Msg = Message.Type<typeof Msg>

/** The reason text of whatever ended the command: a protocol error's reason, else the defect's message. */
const reasonOf = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause)
  if (typeof error === "object" && error !== null) {
    if ("reason" in error && typeof error.reason === "string") return error.reason
    if ("message" in error && typeof error.message === "string" && error.message !== "") return error.message
  }
  return String(error)
}

const settle = <A, E, R>(work: Effect.Effect<A, E, R>, onSuccess: (a: A) => Msg): Effect.Effect<Msg, never, R> =>
  work.pipe(
    Effect.map(onSuccess),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause as Cause.Cause<never>) : Effect.succeed(Msg.SendFailed({ reason: reasonOf(cause) }))
    ),
  )

/** A task for the orchestrator, in main. */
export const SendRequest = Command.make("ui-app/SendRequest", { overlap: "queue" }, (text: string) =>
  settle(Talk.use((talk) => talk.request(text)), (ref) => Msg.RequestSent({ ref })))

/** Close the owner's question with this answer; the asker's task is ready again. */
export const SendAnswer = Command.make("ui-app/SendAnswer", { overlap: "queue" }, (ask: TaskId, text: string) =>
  settle(Talk.use((talk) => talk.answer(ask, text)), () => Msg.AnswerSent({ ask })))
