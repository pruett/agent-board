/** One task: its header, every message oldest first, its result when closed, and the answer Composer on an open ask for the owner. */
import type { TaskId, Thread } from "@agent-board/protocol"
import { Component, type H, Message, type Node } from "@agent-board/ui-runtime"
import { DateTime, Option, Schema } from "effect"
import { authorName } from "./author.ts"
import { Composer } from "./Composer.ts"
import { badge, isClosed, whenLoaded } from "./parts.ts"
import { ThreadQuery } from "./queries.ts"

const time = (at: DateTime.Utc): string => DateTime.formatIso(at).slice(0, 16).replace("T", " ")

const body = (h: H<any, any, any>, thread: Thread): Node => {
  const task = thread.task
  const open = !isClosed(task)
  return h.stack({ key: "thread", gap: 8 }, [
    h.stack({ key: "header", gap: 4 }, [
      h.stack({ key: "line", direction: "row", gap: 8 }, [
        badge(h, task),
        h.text({ key: "title", role: "title", testId: "thread-title" }, `#${task.id} ${task.kind} · ${task.for}`),
      ]),
      h.text(
        { key: "meta", role: "muted" },
        [`for ${task.for}`, `from ${task.from}`, ...Option.toArray(task.project), task.state].join(" · "),
      ),
      h.text({ key: "brief", testId: "thread-brief" }, task.brief),
    ]),
    thread.messages.length === 0
      ? h.empty({ key: "none", text: "No messages yet." })
      : h.list({ key: "messages", testId: "messages" }, thread.messages.map((m, i) =>
        h.stack({ key: `m${i}`, gap: 2 }, [
          h.text({ key: "who", role: "muted" }, `${authorName(m.from)} · ${time(m.at)}`),
          h.text({ key: "text" }, m.text),
        ]))),
    ...Option.match(task.result, {
      onNone: () => [],
      onSome: (r) => isClosed(task) ? [h.text({ key: "result", testId: "thread-result" }, `Result: ${r}`)] : [],
    }),
    ...(open && task.kind === "ask" && task.for === "owner"
      ? [h.child(Composer, {
        action: { _tag: "Answer", ask: task.id },
        placeholder: "Answer",
        submitLabel: "Send",
        fieldId: "answer",
        buttonId: "send-answer",
      }, `answer-${task.id}`)]
      : []),
  ])
}

export const TaskThread = Component.make({
  name: "TaskThread",
  Model: Schema.Struct({}),
  Message: Message.make({ Noop: {} }),
  init: (_: { readonly id: TaskId }) => ({}),
  update: (ctx) => ctx.model,
  queries: { thread: { query: ThreadQuery, args: (_, props) => ({ id: props.id }) } },
  view: (h, _model, props) =>
    h.stack({ key: "detail", testId: `thread-${props.id}` }, [
      // A failed refetch means the board no longer gives this task: show why, not the stale thread and its Composer.
      whenLoaded(h, h.queries.thread, (thread) => body(h, thread), { staleOnFailure: false }),
    ]),
})
