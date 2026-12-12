/**
 * The talking verbs over the board. Each checks the chain and the text first and refuses before
 * touching VB; a write that fails after an earlier one undoes what it can, so no refusal leaves a
 * half-made question or a leaked claim. The caller's role and current task decide every channel,
 * label and recipient.
 */
import { Clock, Effect, Layer, Option } from "effect"
import { Board, type BoardTask, type Labels, type Message, MessageId, TaskId } from "./Board.ts"
import { Caller } from "./Caller.ts"
import { channelAbove, channelBelow, childrenOf, mainChannel, parentOf, projectChannel, projectContextChannel, refusal, type Verb } from "./chain.ts"
import { startProjectReview } from "./Closing.ts"
import { nextValue, parseNext, phaseRole, prOf } from "./PlanSummary.ts"
import { type BoardError, NoCurrentTask, NotAllowed } from "./errors.ts"
import {
  aboutOf,
  allProjects,
  askingIds,
  askingValue,
  failAndRaise,
  finishWait,
  settleNeed,
  fits,
  label,
  MESSAGE_MAX,
  protocolTasks,
  resultReply,
  sourceOf,
  summary,
  taskLabels,
  toTask,
} from "./internal.ts"
import { assignable, type Intent, intentLine, type IntentKind, projectsOf } from "./Intent.ts"
import { TaskRef } from "./Read.ts"
import { type AskOptions, type Assignment, Talk } from "./Talk.ts"
import { dueAt, localTime, Workday } from "./Workday.ts"

/** A task that is over: nothing more can be assigned from it or waited on. */
const finished = (t: BoardTask) => t.state === "completed" || t.state === "failed" || t.state === "canceled"

/** A default answer is a label value: VB keeps at most 256 characters. */
const DEFAULT_MAX = 256

/** The line a question to the owner ends with when it has a default: what it becomes, and when. */
const defaultLine = (labels: Labels) => {
  const answer = labels[label.default]
  const due = labels[label.due]
  return answer === undefined || due === undefined ? "" : `\n\nDefault if nobody answers by ${localTime(Number(due))}: ${answer}`
}

/** Run `undo` when `effect` fails, keeping the original failure. */
const orUndo = <A, E, R, R2>(effect: Effect.Effect<A, E, R>, undo: Effect.Effect<unknown, BoardError, R2>) =>
  effect.pipe(Effect.tapError(() => Effect.ignore(undo)))

/** Talk over Board, for the Caller. */
export const TalkLive: Layer.Layer<Talk, never, Board | Caller> = Layer.effect(
  Talk,
  Effect.gen(function*() {
    const board = yield* Board
    const caller = yield* Caller
    const role = caller.role
    const a = role === "lead" ? "a lead" : "the orchestrator"

    const allowed = (verb: Verb) =>
      Option.match(refusal(role, verb, caller.strict ?? true), {
        onNone: () => Effect.void,
        onSome: (reason) => Effect.fail(new NotAllowed({ role, verb, reason })),
      })
    const refuse = (verb: Verb, reason: string) => Effect.fail(new NotAllowed({ role, verb, reason }))
    const current = (verb: Verb) =>
      Option.match(caller.task, {
        onNone: () =>
          Effect.fail(
            new NoCurrentTask({ role, verb, reason: `${verb} acts on your current task, and this session has none (no AGENT_BOARD_TASK)` }),
          ),
        onSome: (task) => Effect.succeed(task),
      })
    const ref = (t: { readonly id: TaskId; readonly channel: string }) => new TaskRef({ id: t.id, channel: t.channel })

    /** The open tasks assigned from `parent`. A failed one is settled: a parent never waits on it (settleNeed). */
    const openChildren = (parent: TaskId) => {
      const below = channelBelow(role, Option.getOrUndefined(caller.project)).pipe(Option.getOrElse(() => allProjects))
      return board.listTasks(below, { state: "all", labels: { [label.parent]: parent } }).pipe(
        Effect.flatMap((all) => protocolTasks("wait", all)),
        Effect.map((all) => all.filter((t) => t.kind === "assign" && t.state !== "completed" && t.state !== "canceled" && t.state !== "failed")),
      )
    }

    /** A new thread in main: the orchestrator's runner sees it, reacts 👀 and makes it a task. */
    const request = Effect.fn("Talk.request")(function*(text: string) {
      yield* allowed("request")
      yield* fits("request", text)
      const made = yield* board.post(mainChannel, text, { [label.from]: "owner" })
      return new TaskRef({ id: made.id, channel: made.channel })
    })

    /** The owner's thread in main that a task serves; refused when there is none. */
    const ownerThread = (verb: Verb, id: TaskId) =>
      sourceOf(board, id).pipe(
        Effect.flatMap(Option.match({
          onNone: () => refuse(verb, `#${id} came from no thread of the owner's in main`),
          onSome: (root) => Effect.succeed(root),
        })),
      )

    /**
     * A request is assigned from only once it is triaged as work or change, and only in a project its
     * intent names; so the label on the owner's thread always says what was done with it.
     */
    const triaged = (id: TaskId, request: BoardTask, project: string) => {
      const intent = request.labels[label.intent]
      const projects = askingIds(request.labels[label.intentProjects])
      const again = (to: string) => `if that is wrong, triage #${id} again ${to}`
      if (intent === undefined) {
        return refuse("assign", `triage #${id} first: say what the owner wants (agent-board triage), then assign from it`)
      }
      if (!assignable.includes(intent as IntentKind)) {
        return refuse("assign", `#${id} is triaged as ${intent}, so nothing is assigned from it; ${again("as work or change")}`)
      }
      if (!projects.includes(project)) {
        return refuse("assign", `#${id} is triaged for ${projects.join(", ")}, not ${project}; ${again(`naming ${project}`)}`)
      }
      return Effect.void
    }

    const triage = Effect.fn("Talk.triage")(function*(intent: Intent) {
      yield* allowed("triage")
      const id = yield* current("triage")
      const task = yield* board.task(id).pipe(Effect.flatMap((t) => toTask("triage", t)))
      if (task.kind !== "request") return yield* refuse("triage", `#${id} is ${task.kind === "ask" ? "a question" : `an ${task.kind}`}, not a request from the owner`)
      if (finished(yield* board.task(id))) return yield* refuse("triage", `#${id} is over: nothing more is done with it`)
      const projects = projectsOf(intent)
      yield* board.addLabels(id, {
        [label.intent]: intent.intent,
        ...(projects.length > 0 ? { [label.intentProjects]: projects.join(",") } : {}),
      })
      if (projects.length === 0) yield* board.removeLabels(id, [label.intentProjects])
      // A line in the owner's thread, so the owner sees what the orchestrator made of the request.
      yield* board.reply(id, intentLine(intent), { [label.from]: "orchestrator", [label.intent]: intent.intent })
    })

    const assign = Effect.fn("Talk.assign")(function*(input: Assignment) {
      yield* allowed("assign")
      // Who is below whom holds whatever `strict` says: a role with none below it has no one to assign to.
      if (childrenOf(role).length === 0) {
        return yield* refuse("assign", `${/^[aeiou]/.test(role) ? "an" : "a"} ${role} has no role below it`)
      }
      const parentId = yield* current("assign")
      if (!childrenOf(role).includes(input.to)) {
        return yield* refuse("assign", `${a} assigns to ${childrenOf(role).join(", ")}, not ${input.to}`)
      }
      yield* fits("assign", input.brief)
      const project = Option.fromNullishOr(input.project).pipe(Option.orElse(() => caller.project))
      const channel = channelBelow(role, Option.getOrUndefined(project))
      if (Option.isNone(channel)) return yield* refuse("assign", `${a} assigns within a project: name one`)
      const parent = yield* board.task(parentId)
      if (finished(parent)) return yield* refuse("assign", `#${parentId} is ${parent.state}: nothing more is assigned from it`)
      if (parent.labels[label.kind] === "request") yield* triaged(parentId, parent, Option.getOrThrow(project))
      const made = yield* board.createTask({
        channel: channel.value,
        text: input.brief,
        labels: taskLabels({ for: input.to, from: role, kind: "assign", project, parent: Option.some(parentId) }),
        ...(input.after ? { needs: input.after } : {}),
      })
      // A parent that already waits (no one holds it) waits for this child too.
      if (parent.state !== "claimed") {
        yield* orUndo(
          board.task(parentId).pipe(
            Effect.flatMap((now) => board.setNeeds(parentId, [...now.needs.filter((n) => n !== made.id), made.id])),
          ),
          board.cancel(made.id, "could not add it to its parent's needs"),
        )
      }
      return ref(made)
    })

    /**
     * The project an approval ask is for: the caller's, else the task's, else the one project its
     * request was triaged for; refused when none or several.
     */
    const approvalProject = (id: TaskId, mine: BoardTask) => {
      const named = Option.getOrUndefined(caller.project) ?? mine.labels[label.project]
      if (named !== undefined) return Effect.succeed(named)
      const triaged = askingIds(mine.labels[label.intentProjects])
      return triaged.length === 1
        ? Effect.succeed(triaged[0]!)
        : refuse(
          "ask",
          triaged.length === 0
            ? `--approval asks the owner to approve one project's PRD, and #${id} names no project: triage it as work in that project first`
            : `--approval asks about one project, and #${id} is triaged for ${triaged.join(", ")}: ask once per project from its own task`,
        )
    }

    /** The request `root` when the project holds its own PRD (`prd:<root>`, docs/adr/0001-per-request-prd.md); none otherwise. */
    const requestPrd = (project: string, root: TaskId) =>
      board.threads(projectContextChannel(project), { [label.entry]: "doc", [label.key]: `prd:${root}` }).pipe(
        Effect.map((found) => (found.length > 0 ? root : undefined)),
      )

    /**
     * A question from a phase task (build, verify, review) goes to a short plan run with intent
     * `change`, in the project: a task for the orchestrator (which runs the plan phase) about this one, that
     * updates the PRD and answers. This task waits, blocked, until then.
     */
    const askPlan = (id: TaskId, mine: BoardTask, question: string, kind: "ask" | "failed", extra: Labels) =>
      Effect.gen(function*() {
        const project = Option.fromNullishOr(mine.labels[label.project]).pipe(Option.orElse(() => caller.project))
        if (Option.isNone(project)) return yield* refuse("ask", `#${id} is a ${mine.labels[label.phase]} task in no project`)
        const made = yield* board.createTask({
          channel: projectChannel(project.value),
          text: question,
          labels: {
            ...taskLabels({ for: "orchestrator", from: phaseRole(mine.labels[label.phase]!), kind, project, parent: Option.some(id), about: id }),
            [label.phase]: "plan",
            [label.intent]: "change",
            ...(mine.labels[label.row] === undefined ? {} : { [label.row]: mine.labels[label.row]! }),
            ...(mine.labels[label.request] === undefined ? {} : { [label.request]: mine.labels[label.request]! }),
            ...extra,
          },
        })
        return made
      })

    /**
     * An owner call from a project-level phase task: a new thread in main, `❓ <project>: <question>`,
     * labelled `ab.asking` with this task, which waits, blocked. The owner answers in that thread; the
     * take-in watch passes the answer on and lets the task go, as for any question in main.
     */
    const askInMain = (id: TaskId, mine: BoardTask, question: string, withDefault: Labels) =>
      Effect.gen(function*() {
        const project = mine.labels[label.project]
        const text = `${project === undefined ? "" : `${project}: `}${question}${defaultLine(withDefault)}`
        yield* fits("ask", text, "❓ ")
        yield* board.block(id, summary(question))
        const posted = yield* orUndo(
          board.post(mainChannel, `❓ ${text}`, {
            [label.from]: role,
            [label.kind]: "ask",
            [label.about]: id,
            [label.ownerCall]: "true",
            [label.asking]: askingValue([id]),
            ...withDefault,
            ...(project === undefined ? {} : { [label.project]: project }),
          }),
          board.unblock(id),
        )
        yield* board.reply(id, `ask #${posted.id} → owner: ${summary(question)}`)
        return new TaskRef({ id: TaskId.make(posted.id), channel: mainChannel })
      })

    /**
     * A question's default and when it is due (`ab.default`, `ab.due`), from the clock now and the
     * owner's working day; none without a default. Refused with `approval` (only the owner approves:
     * a default reply never does) and when the default does not fit a label.
     */
    const defaultLabels = (options: AskOptions) =>
      Effect.gen(function*() {
        if (options.default === undefined) return {} as Labels
        const answer = options.default.trim()
        if (answer === "") return yield* refuse("ask", "--default needs an answer")
        if (options.approval === true) return yield* refuse("ask", "--default does not go with --approval: only the owner approves a PRD")
        if (answer.length > DEFAULT_MAX) return yield* refuse("ask", `--default is at most ${DEFAULT_MAX} characters, and this one has ${answer.length}`)
        const now = yield* Clock.currentTimeMillis
        const hours = yield* Workday
        return { [label.default]: answer, [label.due]: String(dueAt(now, hours)) } as Labels
      })

    const ask = Effect.fn("Talk.ask")(function*(question: string, options: AskOptions = {}) {
      yield* allowed("ask")
      const id = yield* current("ask")
      yield* fits("ask", question)
      const withDefault = yield* defaultLabels(options)
      const mine = yield* board.task(id)
      const task = yield* toTask("ask", mine)
      const parent = Option.getOrThrow(parentOf(role))
      const approval = options.approval === true
      const ownerCall: Labels = options.ownerCall === true || approval ? { [label.ownerCall]: "true" } : {}
      const phase = mine.labels[label.phase]
      if (phase !== undefined && phase !== "plan" && mine.labels[label.row] === undefined && options.ownerCall === true && !approval) {
        // A project-level phase task (the project's review, learn) came from no thread of the owner's:
        // its owner call starts one in main, which the take-in watch wakes it from.
        return yield* askInMain(id, mine, question, withDefault)
      }
      if (phase !== undefined && phase !== "plan" && !approval) {
        // A builder's question changes the plan: it starts a plan `change` run, not a lead's answer.
        const made = yield* askPlan(id, mine, question, "ask", { ...ownerCall, ...withDefault })
        yield* orUndo(board.block(id, summary(question)), board.cancel(made.id, "the question could not be raised"))
        yield* board.reply(id, `ask #${made.id} → plan (change): ${summary(question)}`)
        return ref(made)
      }
      if (approval && parent !== "owner") {
        return yield* refuse("ask", `--approval asks the owner, and ${a} asks the ${parent}: the plan phase (the orchestrator) asks for approval`)
      }
      if (parent === "owner") {
        // The owner hears it in the thread the work came from (for the orchestrator, its own task's
        // thread); this task waits, blocked, until the owner replies there and the runner lets it go.
        const source = yield* sourceOf(board, id)
        // A chain that reaches no thread of the owner's (a question from under a build task that
        // `plan approve` made) starts one in main; answer and relay find it by its ab.about.
        if (Option.isNone(source)) {
          return approval ? yield* refuse("ask", `#${id} came from no thread of the owner's in main`) : yield* askInMain(id, mine, question, withDefault)
        }
        const root = source.value
        const project = approval ? yield* approvalProject(id, mine) : undefined
        // The PRD the approval is about: the request's own (`prd:<request>`, the owner's thread's root)
        // when the project has one, else the project's. The ask records it, so approve answers only its own.
        const request = project === undefined ? undefined : yield* requestPrd(project, root)
        const of = `${project}${request === undefined ? "" : ` --request ${request}`}`
        const text = project === undefined
          ? `${question}${defaultLine(withDefault)}`
          : `approval for ${project}${request === undefined ? "" : `, request #${request}`}: ${question}\n\nRead it with \`agent-board plan show ${of}\`; reply \`approve\` here, or approve with \`agent-board plan approve ${of}\` (\`--agent T2=<agent>\` to change a task's agent).`
        yield* fits("ask", text, "❓ ")
        yield* board.block(id, summary(question))
        const approvalLabel: Labels = project === undefined ? {} : { [label.approval]: project }
        const requestLabel: Labels = request === undefined ? {} : { [label.request]: request }
        // Labelled with the task it is about, so the question in the owner's thread points back down the chain.
        yield* board.reply(root, `❓ ${text}`, { [label.kind]: "ask", [label.about]: id, ...ownerCall, ...approvalLabel, ...requestLabel, ...withDefault })
        if (project !== undefined) yield* board.addLabels(root, approvalLabel)
        // One entry per question: several can wait in one thread (two leads' questions passed up).
        const pending = yield* board.thread(root).pipe(Effect.map((t) => askingIds(t.root.labels[label.asking])))
        yield* board.addLabels(root, { [label.asking]: askingValue([...pending.filter((p) => p !== id), id]) })
        // A question held from below (not the thread's own task) notes in its own thread that it went up.
        if (root !== id) yield* board.reply(id, `ask #${root} → owner: ${summary(question)}`)
        return new TaskRef({ id: root, channel: mainChannel })
      }
      const channel = channelAbove(role, Option.getOrUndefined(caller.project)).pipe(Option.getOrElse(() => mine.channel))
      const made = yield* board.createTask({
        channel,
        text: question,
        labels: {
          ...taskLabels({ for: parent, from: role, kind: "ask", project: caller.project, parent: Option.some(id), about: id }),
          ...ownerCall,
          ...withDefault,
        },
      })
      const undo = board.cancel(made.id, "the question could not be raised")
      if (task.kind === "ask" || task.kind === "failed") {
        // A question I hold came from below and isn't mine to unblock later from above: it waits on
        // my question through needs, so the answer up there only completes its own task.
        yield* orUndo(board.block(id, summary(question)), undo)
        yield* orUndo(
          board.setNeeds(id, [...mine.needs.filter((n) => n !== made.id), made.id]).pipe(Effect.andThen(board.unblock(id))),
          undo.pipe(Effect.andThen(board.unblock(id))),
        )
      } else {
        yield* orUndo(board.block(id, summary(question)), undo)
      }
      yield* board.reply(id, `ask #${made.id} → ${parent}: ${summary(question)}`)
      return ref(made)
    })

    const relay = Effect.fn("Talk.relay")(function*(id: TaskId, text: string) {
      yield* allowed("relay")
      yield* fits("relay", text)
      const root = yield* ownerThread("relay", id)
      const pending = yield* board.thread(root).pipe(Effect.map((t) => askingIds(t.root.labels[label.asking])))
      if (!pending.includes(id)) return yield* refuse("relay", `#${id} is not waiting on the owner`)
      // The owner's words, as the owner's reply naming the question: the take-in watch lets the task go, as for any reply,
      // and an approval word ("approve") on an approval ask approves the plan, as the owner's own reply would.
      yield* board.reply(root, text, { [label.from]: "owner", [label.answers]: id, [label.via]: "orchestrator" })
    })

    /**
     * Whether an owner's reply in main answers this question: the question it names (`ab.answers`)
     * or the one the take-in watch woke with it (`ab.relayed`) is this one, or a question raised about it
     * on the way up (the orchestrator's own ask to the owner, about a lead's), a few levels deep.
     */
    const answers = (reply: Message, question: TaskId) =>
      Effect.gen(function*() {
        let at = reply.labels[label.answers] ?? reply.labels[label.relayed]
        for (let depth = 0; depth < 4 && at !== undefined; depth++) {
          if (at === question) return true
          const task = yield* board.task(TaskId.make(at)).pipe(Effect.option)
          if (Option.isNone(task)) return false
          at = Option.getOrUndefined(aboutOf(task.value))
        }
        return false
      })

    /**
     * Whether the owner wrote a message: labelled `ab.from` owner (the CLI, the map, a relay), or
     * unlabelled and posted by the owner's principal itself (the web app, Rex). Every role shares
     * the owner's token and writes as its own profile (`<owner>+lead`), so its author is never the
     * bare principal, and its `ab.from` names its role. The board's default answer (`ab.from`
     * `default`, posted when the owner let a question with a default run out) stands for the owner's.
     */
    const ownersMessage = (m: Message) =>
      m.labels[label.from] !== undefined
        ? Effect.succeed(m.labels[label.from] === "owner" || m.labels[label.from] === "default")
        : board.principal().pipe(Effect.map((owner) => m.author === owner))

    const answer = Effect.fn("Talk.answer")(function*(id: TaskId, text: string, response?: string) {
      yield* allowed("answer")
      yield* fits("answer", text, "answer: ")
      if (role === "owner") {
        // A reply in the owner's thread: the thread itself, or the one the task named serves.
        const message = yield* board.thread(MessageId.make(id)).pipe(Effect.map((t) => t.root))
        const thread = message.channel === mainChannel ? message.id : yield* ownerThread("answer", id)
        const root = message.channel === mainChannel ? message : yield* board.thread(thread).pipe(Effect.map((t) => t.root))
        // Name the question answered, so it lets go that task and not the thread's oldest question.
        const named = askingIds(root.labels[label.asking]).includes(id) ? { [label.answers]: id } : {}
        const tagged = response === undefined ? named : { ...named, [label.response]: response }
        yield* board.reply(thread, text, tagged, response)
        return
      }
      const root = yield* board.task(id)
      const question = yield* toTask("answer", root)
      if (question.kind !== "ask" && question.kind !== "failed") {
        return yield* refuse("answer", `#${id} is ${question.kind === "assign" ? "an assignment" : "a request"}, not a question`)
      }
      if (question.for !== role) return yield* refuse("answer", `#${id} is a question for the ${question.for}`)
      if (root.state !== "ready" && root.state !== "claimed") {
        return yield* refuse("answer", `#${id} is ${root.state}, not waiting for an answer`)
      }
      // Only the owner answers an owner-call ask: an agent passes on the owner's reply in main, named
      // by its message id (or its response id): the owner's, in the ask's thread in main, and an
      // answer to this question.
      if (root.labels[label.ownerCall] !== undefined) {
        if (response === undefined || response === "") {
          return yield* refuse(
            "answer",
            `#${id} is an owner call: only the owner can answer it. Ask the owner with \`agent-board ask\`, then answer with --response <id>, the message id of their reply in main (the "owner's reply" on your answer line)`,
          )
        }
        const source = yield* ownerThread("answer", id)
        const thread = yield* board.thread(source)
        const reply = [thread.root, ...thread.replies].find((m) => m.id === response || m.labels[label.response] === response)
        if (reply === undefined) {
          return yield* refuse("answer", `#${id} is an owner call, and #${source} in main has no message ${response}`)
        }
        if (!(yield* ownersMessage(reply))) {
          const by = reply.labels[label.from] ?? reply.author
          return yield* refuse("answer", `#${id} is an owner call, and message ${reply.id} in #${source} is the ${by}'s, not the owner's`)
        }
        if (!(yield* answers(reply, id))) {
          return yield* refuse("answer", `#${id} is an owner call, and the owner's reply ${reply.id} answers another question, not this one`)
        }
        yield* board.addLabels(MessageId.make(id), { [label.response]: reply.id })
      }
      if (root.state === "ready") {
        const claim = yield* board.claim(id)
        yield* orUndo(board.complete(id, summary(text)), board.release(claim))
      } else {
        yield* board.complete(id, summary(text))
      }
      yield* resultReply(board, id, "answer", text)
      // The task it is about: let it go, unless it waits on this question through needs (it is then
      // ready by itself, and may be in a channel this caller can't write).
      const about = aboutOf(root)
      if (Option.isSome(about)) {
        const asker = yield* board.task(about.value)
        if (!asker.needs.includes(id)) {
          yield* board.reply(about.value, `answer: ${text}`)
          if (question.kind === "failed") yield* board.reopen(about.value)
          else yield* board.unblock(about.value)
        }
      }
    })

    const done = Effect.fn("Talk.done")(function*(result: string) {
      yield* allowed("done")
      const task = yield* current("done")
      yield* fits("done", result, "done: ")
      yield* board.complete(task, summary(result))
      // The orchestrator's task is the owner's thread, so the owner reads the result there.
      yield* resultReply(board, task, "done", result)
      // A phase task's PR and head commit, as its result names them, go on the task for the phases after it.
      const found = prOf(result)
      const named: Labels = {
        ...(found.pr === undefined ? {} : { [label.pr]: found.pr }),
        ...(found.head === undefined ? {} : { [label.head]: found.head }),
      }
      const phase = (yield* board.task(task)).labels[label.phase]
      if (phase !== undefined && Object.keys(named).length > 0) yield* board.addLabels(task, named)
      yield* nextPhase(task, result)
      yield* closeWhenReviewed(task)
    })

    /**
     * A row's review done with no phase after it: when it was the last row to get through review, the
     * board starts the project's review (Closing.ts), once however many reviews finish at once.
     */
    const closeWhenReviewed = (id: TaskId) =>
      Effect.gen(function*() {
        const root = yield* board.task(id)
        const project = root.labels[label.project]
        if (root.labels[label.phase] !== "review" || root.labels[label.row] === undefined || project === undefined) return
        if (parseNext(root.labels[label.next]).length > 0) return
        // A request's rows close on their own: its closing review, when its last row is through review.
        const request = root.labels[label.request]
        const started = yield* startProjectReview(board, project, role, { whenReviewed: true, request })
        if (Option.isSome(started)) {
          yield* board.reply(id, `every task's review is done: the ${request === undefined ? "project" : `request #${request}`}'s review is #${started.value}`)
        }
      })

    /** The labels a phase task carries to the next one: its row (and request), PRD version, PR, workspace and the like. */
    const carriedLabels = [
      label.row,
      label.request,
      label.prdVersion,
      label.branch,
      label.workspace,
      label.project,
      label.ticket,
      label.base,
      label.pr,
      label.head,
      label.close,
      label.returns,
    ]
    const carry = (root: BoardTask) =>
      Object.fromEntries(carriedLabels.flatMap((k) => (root.labels[k] === undefined ? [] : [[k, root.labels[k]!] as const])))

    /**
     * A phase task done: the board makes the next phase's task, per `ab.next` (written at approval
     * from config.toml's [pipeline] and [routes]): build → verify → review for a row; the project's review →
     * learn for the project. It is assigned from the one done, carries the row and the PRD version
     * (and the branch, workspace, PR and head, when set), and opens with the first line of the one
     * done (the row), then the result it takes. An orchestrator's phase (learn) goes in `p/<project>`.
     */
    const nextPhase = (id: TaskId, result: string) =>
      Effect.gen(function*() {
        const root = yield* board.task(id)
        const phase = root.labels[label.phase]
        const [next, ...rest] = parseNext(root.labels[label.next])
        if (phase === undefined || next === undefined) return
        const row = root.text.split("\n")[0]!.trim()
        const brief = `${row}\n\n${phase} #${id} done: ${result}`
        const forRole = phaseRole(next.phase)
        const project = root.labels[label.project]
        const made = yield* board.createTask({
          channel: forRole === "orchestrator" && project !== undefined ? projectChannel(project) : root.channel,
          text: brief.length <= MESSAGE_MAX ? brief : `${brief.slice(0, MESSAGE_MAX - 1)}…`,
          labels: {
            ...taskLabels({
              for: forRole,
              from: role,
              kind: "assign",
              project: Option.fromNullishOr(project),
              parent: Option.some(id),
            }),
            ...carry(root),
            [label.phase]: next.phase,
            ...(next.agent === undefined ? {} : { [label.agent]: next.agent }),
            ...(rest.length === 0 ? {} : { [label.next]: nextValue(rest) }),
          },
        })
        yield* board.reply(id, `${next.phase} #${made.id} → ${next.agent ?? "open"}`)
      })

    /** How many failures a phase task gets before it goes to a plan `change` run; the first is retried. */
    const FAILURES_TO_PLAN = 2

    const fail = Effect.fn("Talk.fail")(function*(reason: string) {
      yield* allowed("fail")
      const task = yield* current("fail")
      const root = yield* board.task(task)
      const phase = root.labels[label.phase]
      if (phase === undefined || phase === "plan") return yield* failAndRaise(board, task, reason)
      yield* fits("fail", reason, "failed: ")
      const row = root.labels[label.row]
      const returns = (Number(root.labels[label.returns]) || 0) + 1
      if ((phase === "verify" || phase === "review") && row !== undefined && returns < RETURNS_TO_PLAN) {
        return yield* sendBack(task, root, phase, reason, returns)
      }
      // A phase task fails, then runs again; failing a second time (or a row sent back to build a
      // second time) starts a plan `change` with the reason, which reopens it once the PRD is updated.
      const failures = (Number(root.labels[label.failures]) || 0) + 1
      yield* board.addLabels(task, { [label.failures]: String(failures) })
      yield* board.fail(task, summary(reason))
      yield* resultReply(board, task, "failed", reason)
      if (failures < FAILURES_TO_PLAN && returns < RETURNS_TO_PLAN) {
        yield* board.reopen(task)
        yield* board.reply(task, `failed ${failures} time; it runs again (a second failure goes to plan as a change)`)
        return
      }
      const why = failures >= FAILURES_TO_PLAN ? `failed ${failures} times` : `sent its row back to build ${returns} times`
      const made = yield* askPlan(task, root, `#${task}${row === undefined ? "" : ` (${row}, ${phase})`} ${why}: ${reason}`, "failed", {})
      yield* board.reply(task, `${why}: plan #${made.id} (change) updates the PRD, then reopens it`)
    })

    /** How many times verify or review may send a row back to build; the next goes to a plan `change` run. */
    const RETURNS_TO_PLAN = 2

    /**
     * Verify or review failed a row: the work goes back to build. The board fails this task with the
     * findings and makes a new build task for the row, assigned from it (`ab.returned`), with the
     * first build's agent and the phases after it, in the same branch and worktree. Its prompt shows
     * the findings; verify and review run again after it.
     */
    const sendBack = (id: TaskId, root: BoardTask, phase: string, reason: string, returns: number) =>
      Effect.gen(function*() {
        yield* board.fail(id, summary(reason))
        yield* resultReply(board, id, "failed", reason)
        // The row's first build task: its agent and the phases after it.
        let build: BoardTask | undefined
        let at: string | undefined = root.labels[label.parent]
        for (let depth = 0; at !== undefined && depth < 8 && build === undefined; depth++) {
          const t: BoardTask = yield* board.task(TaskId.make(at))
          if (t.labels[label.phase] === "build") build = t
          at = t.labels[label.parent]
        }
        const row = root.text.split("\n")[0]!.trim()
        const brief = `${row}\n\n${phase} #${id} sent it back: ${reason}`
        const agent = build?.labels[label.agent]
        const next = build?.labels[label.next] ?? nextValue([{ phase, agent: root.labels[label.agent] }])
        const made = yield* board.createTask({
          channel: root.channel,
          text: brief.length <= MESSAGE_MAX ? brief : `${brief.slice(0, MESSAGE_MAX - 1)}…`,
          labels: {
            ...taskLabels({
              for: phaseRole("build"),
              from: role,
              kind: "assign",
              project: Option.fromNullishOr(root.labels[label.project]),
              parent: Option.some(id),
            }),
            ...carry(root),
            [label.phase]: "build",
            ...(agent === undefined ? {} : { [label.agent]: agent }),
            [label.next]: next,
            [label.returned]: id,
            [label.returns]: String(returns),
          },
        })
        yield* board.reply(id, `sent back to build: #${made.id} → ${agent ?? "open"}`)
      })

    const wait = Effect.fn("Talk.wait")(function*() {
      yield* allowed("wait")
      const task = yield* current("wait")
      const children = yield* openChildren(task)
      if (children.length === 0) {
        return yield* refuse("wait", `nothing to wait for: no open task was assigned from #${task}; assign one, or finish with done`)
      }
      const needs = children.map((t) => t.id)
      const now = yield* board.task(task)
      const same = now.needs.length === needs.length && needs.every((n) => now.needs.includes(n))
      if (now.state !== "claimed" && same) return
      if (now.state !== "claimed") return yield* board.setNeeds(task, needs)
      // The board takes needs only on a task no one holds: park it, saying on what, then finish.
      yield* board.addLabels(task, { [label.waitOn]: needs.join(" ") })
      yield* board.block(task, `waiting on ${needs.map((n) => `#${n}`).join(" ")}`)
      yield* finishWait(board, yield* board.task(task))
    })

    const cancel = Effect.fn("Talk.cancel")(function*(id: TaskId, reason: string) {
      yield* allowed("cancel")
      const child = yield* board.task(id).pipe(Effect.flatMap((t) => toTask("cancel", t)))
      if (child.kind !== "assign" || child.from !== role) return yield* refuse("cancel", `#${id} was not assigned by ${a}`)
      yield* board.cancel(id, summary(reason))
      yield* settleNeed(board, yield* board.task(id))
    })

    return Talk.of({ request, assign, ask, answer, relay, done, fail, wait, cancel, triage })
  }),
)
