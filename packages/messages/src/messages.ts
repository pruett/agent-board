/**
 * Every kind of message in the organization, as Effect schemas over board labels.
 *
 * A message's kind lives in its `msg` label, and its other labels are the kind's fields; the text is
 * the body. Agents write these labels when they post, so code reads an agent's message without a
 * model. The owner writes plain text: a classifier picks its intent and the project it is about,
 * and labels it `msg=owner intent=… [project=…]`; from then on it is handled the same way.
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
  goal: "The owner asks for new work: something to build, fix, research or start that is not already under way.",
  question: "The owner asks for information, such as status, an explanation or what happened. Asking about work is not asking for work.",
  change: "The owner changes work already under way: pause it, cancel it, reorder it or change its scope.",
  rule: "The owner sets a standing instruction for how all work is done from now on, not one piece of work.",
  note: "The owner shares information or a reaction and asks for nothing.",
} as const

export const Intent = Schema.Literals(["goal", "question", "change", "rule", "note"])
export type Intent = typeof Intent.Type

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
 * Each kind, keyed by its `msg` label. An answer is not a kind: it is a reply in the thread it
 * answers, and its thread's root says what it answers.
 */
export const Message = Schema.Union([
  /**
   * The owner's post, once classified at the orchestrator's intake. In hq it goes to the orchestrator; `project` is the project
   * the classifier found it is about, a hint the orchestrator acts on (absent: a new project, none, or unsure).
   * In a project channel, @mentioning its lead, it goes to that lead.
   */
  Schema.Struct({ msg: Schema.tag("owner"), intent: Intent, project: Schema.optionalKey(Project) }),
  /** the orchestrator hands a project's lead a goal: a task in hq. */
  Schema.Struct({ msg: Schema.tag("goal"), goal: Project }),
  /** A question one level up: a task in hq, blocked until answered in its thread. */
  Schema.Struct({ msg: Schema.tag("ask"), ask: Asker }),
  /** A lead tells the orchestrator how a goal ended: a reply in the goal's thread. */
  Schema.Struct({ msg: Schema.tag("report"), goal: Project, outcome: Schema.Literals(["completed", "failed"]) }),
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

// ---------------------------------------------------------------------------------------------
// Who may send what

/** Which levels may send each kind. */
export const senders: { readonly [K in Kind]: ReadonlyArray<Level> } = {
  owner: ["owner"],
  goal: ["orchestrator"],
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
export const checkRoute = Effect.fnUntraced(function*(sender: Sender, message: Message): Effect.fn.Return<Message, RouteError> {
  const refuse = (why: string) => new RouteError({ sender: sender.level, msg: message.msg, message: why })
  if (!senders[message.msg].includes(sender.level)) {
    return yield* refuse(`${sender.level} may not send ${message.msg}; senders: ${senders[message.msg].join(", ")}`)
  }
  if (message.msg === "ask") {
    const expected = sender.level === "orchestrator" ? "orchestrator" : `lead-${sender.project}`
    if (message.ask !== expected) return yield* refuse(`ask=${message.ask} must name its sender (${expected})`)
  }
  if ((message.msg === "report" || message.msg === "task") && sender.project === undefined) {
    return yield* refuse(`a lead's ${message.msg} needs its project`)
  }
  if (message.msg === "report" && message.goal !== sender.project) {
    return yield* refuse(`lead-${sender.project} may report only on goal=${sender.project}`)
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
 * Who receives `message`, posted in `channel`. Work goes down, asks and reports go up, and an
 * answer goes back to whoever asked, as a reply in the asker's thread (so it is not a kind here). A
 * rule goes to everyone in its scope.
 */
export const receiver = (message: Message, channel: string): Receiver =>
  Message.match(message, {
    owner: (): Receiver => (channel === "hq" ? { level: "orchestrator" } : { level: "lead", project: channel }),
    goal: (m): Receiver => ({ level: "lead", project: m.goal }),
    ask: (m): Receiver => (m.ask === "orchestrator" ? { level: "owner" } : { level: "orchestrator" }),
    report: (): Receiver => ({ level: "orchestrator" }),
    task: (m): Receiver => ({ level: "worker", project: channel, role: m.role }),
    rule: (m): Receiver => (m.scope === "org" ? { level: "everyone" } : { level: "everyone", project: m.scope }),
  })

// ---------------------------------------------------------------------------------------------
// Labels in and out

const decodeMessage = Schema.decodeUnknownEffect(Message)

/**
 * Reads a board message's labels (or its thread root's). No `msg` label: None, a message no rule
 * covers yet, such as the owner's post before it is classified. A `msg` label with bad fields fails.
 */
export const fromLabels = Effect.fnUntraced(function*(
  labels: Readonly<Record<string, string>>,
): Effect.fn.Return<Option.Option<Message>, InvalidMessage> {
  if (labels.msg === undefined) return Option.none()
  return Option.some(
    yield* decodeMessage(labels).pipe(Effect.mapError((error) => new InvalidMessage({ message: error.message }))),
  )
})

/** The labels to write for `message`, as `vb post|tasks create --label key=value` takes them. */
export const toLabels = (message: Message): Record<string, string> => ({ ...Schema.encodeSync(Message)(message) })
