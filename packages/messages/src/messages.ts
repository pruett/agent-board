/**
 * Every kind of message in the organization, as Effect schemas over board labels.
 *
 * Two families, each its own labels; the text is the body:
 * - A request: what the owner wants, labeled `intent=… [project=…] [due=…]`. The owner writes plain
 *   text in hq and the orchestrator (or a classifier) labels it; the orchestrator hands a request to a
 *   lead as a task in hq with the same labels and `project` set, so the lead wakes on `project=<p>`.
 * - A message between agents: its kind in `msg` (`ask`, `report`, `task`, `rule`), its other labels the
 *   kind's fields. Agents write these labels when they post, so code reads them without a model.
 */
import { Effect, Option, Schema } from "effect"

// ---------------------------------------------------------------------------------------------
// Levels and names

/** The levels of the organization, top first. Questions go up one level; work goes down. */
export const Level = Schema.Literals(["owner", "orchestrator", "lead", "worker"])
export type Level = typeof Level.Type

/** A project's name: its channel, and the `<p>` in `lead-<p>`. */
export const Project = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/))

/** Who is asking: the orchestrator, or a project's lead. */
export const Asker = Schema.Union([Schema.Literal("orchestrator"), Schema.TemplateLiteral(["lead-", Project])])

// ---------------------------------------------------------------------------------------------
// Task labels (the hq taxonomy thread, v1)

export const Role = Schema.Literals(["researcher", "implementer", "reviewer"])
export const TaskType = Schema.Literals(["research", "design", "feature", "fix", "refactor", "test", "docs", "review", "chore"])
export const Risk = Schema.Literals(["low", "high"])

// ---------------------------------------------------------------------------------------------
// What the owner means: the classifier's options. Wording lives here and nowhere else.

/** What each intent means, written for the classifier and for people reading its answers. */
export const intentCriteria = {
  project: "The owner starts a new project: new work that needs its own channel and lead.",
  goal: "The owner asks for an outcome in a project that already exists: something to build, fix, ship or finish, often by a date.",
  question: "The owner asks for information, such as status, an explanation or what happened. Asking about work is not asking for work.",
  change: "The owner changes work already under way: pause it, cancel it, reorder it or change its scope.",
  rule: "The owner sets a standing instruction for how all work is done from now on, not one piece of work.",
  note: "The owner shares information or a reaction and asks for nothing.",
} as const

export const Intent = Schema.Literals(["project", "goal", "question", "change", "rule", "note"])
export type Intent = typeof Intent.Type

/** When a goal must be done: a calendar date (YYYY-MM-DD), read in the owner's time zone. A time of day stays in the text. */
export const Due = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))

/**
 * What the owner wants, labeled `intent=… [project=…] [due=…]`, with no `msg` label. The owner's post
 * in hq carries it once labeled; the orchestrator's hand-off to a lead (a task in hq) carries it with
 * `project` set. `project` names the project (absent on the owner's post: new, none, or unsure).
 */
export const Request = Schema.Struct({
  intent: Intent,
  project: Schema.optionalKey(Project),
  due: Schema.optionalKey(Due),
})
export type Request = typeof Request.Type

/**
 * The classifier's questions about one owner post, asked in one request (see classifier.ts for the
 * state they read). `intent` and `project` are choices; `aboutProject` is the yes/no check that tells
 * code when no project fits, since a choice always picks one.
 */
export const classifierQuestions = {
  intent: "What does the owner want from `message`?",
  aboutProject: {
    instructions: "Is `message` about one of the projects in `projects`?",
    criteria: {
      true: "The message is about work in one of the listed projects.",
      false: "The message starts something new, is about the whole organization, or names no listed project.",
    },
  },
  project: "Which project in `projects` is `message` about?",
} as const

// ---------------------------------------------------------------------------------------------
// The messages

/**
 * Each kind of message between agents, keyed by its `msg` label. An answer is not a kind: it is a
 * reply in the thread it answers, and its thread's root says what it answers.
 */
export const Message = Schema.Union([
  /** A question one level up: a task in hq, blocked until answered in its thread. */
  Schema.Struct({ msg: Schema.tag("ask"), ask: Asker }),
  /** A lead tells the orchestrator how a request ended: a reply in the request's thread. */
  Schema.Struct({ msg: Schema.tag("report"), project: Project, outcome: Schema.Literals(["completed", "failed"]) }),
  /** A lead hands work to a worker: a task in the project channel, claimed by role. */
  Schema.Struct({
    msg: Schema.tag("task"),
    role: Role,
    type: Schema.optionalKey(TaskType),
    risk: Schema.optionalKey(Risk),
  }),
  /**
   * A rule from the owner, standing until it is retired: a root post in hq, its text the rule in the
   * owner's words. `scope` is `org` (every project) or one project's name. Changing it edits the post
   * (the board keeps versions); the label `status=retired` ends it. Every agent reads the live rules
   * for its project at launch, so a rule needs no task or wake-up.
   */
  Schema.Struct({ msg: Schema.tag("rule"), scope: Schema.Union([Schema.Literal("org"), Project]) }),
]).pipe(Schema.toTaggedUnion("msg"))
export type Message = typeof Message.Type
export type Kind = Message["msg"]

/** Anything labeled: a request (`intent`) or a message between agents (`msg`). */
export type Labeled = Request | Message

/** Whether `labeled` is a request (it has no `msg` label). */
export const isRequest = (labeled: Labeled): labeled is Request => !("msg" in labeled)

// ---------------------------------------------------------------------------------------------
// Who may send what

/** Which levels may send each kind. */
export const senders: { readonly [K in Kind | "request"]: ReadonlyArray<Level> } = {
  request: ["owner", "orchestrator"],
  ask: ["lead", "orchestrator"],
  report: ["lead"],
  task: ["lead"],
  rule: ["orchestrator"],
}

/** Who is writing: a level, and the project for a lead. */
export interface Sender {
  readonly level: Level
  readonly project?: string
}

export class InvalidMessage extends Schema.TaggedError<InvalidMessage>()("InvalidMessage", {
  message: Schema.String,
}) {}

export class RouteError extends Schema.TaggedError<RouteError>()("RouteError", {
  sender: Level,
  msg: Schema.String,
  message: Schema.String,
}) {}

/** Whether `sender` may send `message`, as the organization's rules say. */
export const checkRoute = Effect.fnUntraced(function*(sender: Sender, message: Labeled): Effect.fn.Return<Labeled, RouteError> {
  const kind = isRequest(message) ? "request" : message.msg
  const refuse = (why: string) => new RouteError({ sender: sender.level, msg: kind, message: why })
  if (!senders[kind].includes(sender.level)) {
    return yield* refuse(`${sender.level} may not send ${kind}; senders: ${senders[kind].join(", ")}`)
  }
  if (isRequest(message)) {
    // The orchestrator's hand-off goes to one lead, so it names the project.
    if (sender.level === "orchestrator" && message.project === undefined) return yield* refuse("a hand-off to a lead needs its project")
    return message
  }
  if (message.msg === "ask") {
    const expected = sender.level === "orchestrator" ? "orchestrator" : `lead-${sender.project}`
    if (message.ask !== expected) return yield* refuse(`ask=${message.ask} must name its sender (${expected})`)
  }
  if ((message.msg === "report" || message.msg === "task") && sender.project === undefined) {
    return yield* refuse(`a lead's ${message.msg} needs its project`)
  }
  if (message.msg === "report" && message.project !== sender.project) {
    return yield* refuse(`lead-${sender.project} may report only on project=${sender.project}`)
  }
  return message
})

/**
 * Who a message is for: a level, the project for a lead or worker, and the role for a worker.
 * `everyone` is every agent below the owner (orchestrator, leads, workers), narrowed by `project`
 * when set: they read it at launch rather than being woken by it.
 */
export interface Receiver {
  readonly level: Level | "everyone"
  readonly project?: string
  readonly role?: typeof Role.Type
}

/**
 * Who receives `message`, posted in `channel` by `from`. Work goes down, asks and reports go up, and
 * an answer goes back to whoever asked, as a reply in the asker's thread (so it is not a kind here). A
 * rule goes to everyone in its scope. A request from the owner goes to the orchestrator in hq (to
 * the lead in its own channel); the orchestrator's hand-off goes to its project's lead.
 */
export const receiver = (message: Labeled, channel: string, from: Level): Receiver =>
  isRequest(message)
    ? from === "orchestrator" && message.project !== undefined
      ? { level: "lead", project: message.project }
      : channel === "hq" ? { level: "orchestrator" } : { level: "lead", project: channel }
    : Message.match(message, {
      ask: (m): Receiver => (m.ask === "orchestrator" ? { level: "owner" } : { level: "orchestrator" }),
      report: (): Receiver => ({ level: "orchestrator" }),
      task: (m): Receiver => ({ level: "worker", project: channel, role: m.role }),
      rule: (m): Receiver => (m.scope === "org" ? { level: "everyone" } : { level: "everyone", project: m.scope }),
    })

// ---------------------------------------------------------------------------------------------
// Labels in and out

const decodeMessage = Schema.decodeUnknownEffect(Message)
const decodeRequest = Schema.decodeUnknownEffect(Request)

/**
 * Reads a board message's labels (or its thread root's). A `msg` label: a message between agents.
 * Else an `intent` label: a request. Neither: None, a post no rule covers yet, such as the owner's
 * before it is labeled. A known label with bad fields fails.
 */
export const fromLabels = Effect.fnUntraced(function*(
  labels: Readonly<Record<string, string>>,
): Effect.fn.Return<Option.Option<Labeled>, InvalidMessage> {
  const invalid = (error: { readonly message: string }) => new InvalidMessage({ message: error.message })
  if (labels.msg !== undefined) return Option.some<Labeled>(yield* decodeMessage(labels).pipe(Effect.mapError(invalid)))
  if (labels.intent !== undefined) return Option.some<Labeled>(yield* decodeRequest(labels).pipe(Effect.mapError(invalid)))
  return Option.none()
})

/** The labels to write for `message`, as `vb post|tasks create --label key=value` takes them. */
export const toLabels = (message: Labeled): Record<string, string> =>
  isRequest(message) ? { ...Schema.encodeSync(Request)(message) } : { ...Schema.encodeSync(Message)(message) }
