/** The data the screens show, fetched through Read and cached by args; BoardChanged and the send commands invalidate them. */
import { Read, TaskId } from "@agent-board/protocol"
import { Effect, Schema } from "effect"
import { Query } from "@agent-board/ui-runtime"

/** A refetch asked for within this long of the last one is skipped. */
const staleTime = "2 seconds"

const none = Schema.Struct({})

/** The open tasks addressed to the owner. */
export const InboxQuery = Query.make("ui-app/Inbox", {
  args: none,
  run: () => Read.use((read) => read.inbox()),
  staleTime,
})

/** Every request in main, newest first: open ones and recently closed ones. */
export const RequestsQuery = Query.make("ui-app/Requests", {
  args: none,
  run: () => Read.use((read) => read.requests()),
  staleTime,
})

/** A project's tasks as a tree. */
export const TreeQuery = Query.make("ui-app/Tree", {
  args: Schema.Struct({ project: Schema.String }),
  run: ({ project }) => Read.use((read) => read.tree(project)),
  staleTime,
})

/** One task and its thread. */
export const ThreadQuery = Query.make("ui-app/Thread", {
  args: Schema.Struct({ id: TaskId }),
  run: ({ id }) => Read.use((read) => read.thread(id)),
  staleTime,
})
