/**
 * A field and a button that run one send command: SendRequest, or SendAnswer for one ask. Sent clears the
 * text and invalidates what the send changed; Failed keeps the text and shows the board's reason.
 */
import { TaskId } from "@agent-board/protocol"
import { Component, Message } from "@agent-board/ui-runtime"
import { Option, Schema } from "effect"
import { SendAnswer, SendRequest, sendCases } from "./commands.ts"
import { InboxQuery, RequestsQuery, ThreadQuery, TreeQuery } from "./queries.ts"

export const Model = Schema.Struct({
  text: Schema.String,
  sending: Schema.Boolean,
  error: Schema.Option(Schema.String),
})
export type Model = typeof Model.Type

/** Typed and Submit from the view; RequestSent, AnswerSent (Sent) and SendFailed (Failed) from the command. */
export const Msg = Message.make({
  Typed: { value: Schema.String },
  Submit: {},
  ...sendCases,
})
export type Msg = Message.Type<typeof Msg>

/** What the Composer sends. */
export type Action = { readonly _tag: "Request" } | { readonly _tag: "Answer"; readonly ask: TaskId }

export interface Props {
  readonly action: Action
  readonly placeholder: string
  readonly submitLabel: string
  /** testIds of the field and the button. */
  readonly fieldId: string
  readonly buttonId: string
}

export const Composer = Component.make({
  name: "Composer",
  Model,
  Message: Msg,
  init: (_: Props): Model => ({ text: "", sending: false, error: Option.none() }),
  update: (ctx, message) => {
    const m = ctx.model
    switch (message._tag) {
      case "Typed":
        return ctx.evolve({ text: message.value })
      case "Submit": {
        const text = m.text.trim()
        if (text === "" || m.sending) return m
        const action = ctx.props.action
        return ctx.evolve({ sending: true, error: Option.none() })
          .run(action._tag === "Request" ? SendRequest(text) : SendAnswer(action.ask, text))
      }
      case "RequestSent":
        return ctx.evolve({ text: "", sending: false, error: Option.none() })
          .invalidate(RequestsQuery)
          .invalidate(InboxQuery)
      case "AnswerSent":
        return ctx.evolve({ text: "", sending: false, error: Option.none() })
          .invalidate(InboxQuery)
          .invalidate(RequestsQuery)
          .invalidate(ThreadQuery, { id: message.ask })
          .invalidate(TreeQuery)
      case "SendFailed":
        return ctx.evolve({ sending: false, error: Option.some(message.reason) })
    }
  },
  view: (h, model, props) =>
    h.stack({ key: "composer", gap: 4 }, [
      h.stack({ key: "line", direction: "row", gap: 8 }, [
        h.field({
          key: props.fieldId,
          testId: props.fieldId,
          value: model.text,
          placeholder: props.placeholder,
          onInput: (value) => Msg.Typed({ value }),
          onSubmit: Msg.Submit(),
        }),
        h.button({
          key: props.buttonId,
          testId: props.buttonId,
          label: model.sending ? "Sending…" : props.submitLabel,
          variant: "primary",
          disabled: model.sending,
          onPress: Msg.Submit(),
        }),
      ]),
      ...Option.match(model.error, {
        onNone: () => [],
        onSome: (reason) => [h.text({ key: "error", role: "muted", testId: `${props.fieldId}-error` }, `Not sent: ${reason}`)],
      }),
    ]),
})
