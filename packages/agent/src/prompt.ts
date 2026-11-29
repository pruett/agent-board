/**
 * The prompt a fresh agent starts with: the org rules (`org/org.md`), the owner's live rules from
 * the board, its role file (`org/roles/<role>.md`), all read at launch, then the one thing to act on now.
 */
import { Effect } from "effect"
import { Board, type Rule } from "./Board.ts"

/** The owner's live rules as read at launch, or why they could not be read. */
export type LiveRules =
  | { readonly _tag: "Read"; readonly rules: ReadonlyArray<Rule> }
  | { readonly _tag: "Unread"; readonly reason: string }

/** The rules section: one line per rule, nothing when there are none, and where to read them when the read failed. */
export const rulesSection = (owner: string, live: LiveRules): string =>
  live._tag === "Unread"
    ? `# Rules from ${owner}\n\nThe live rules could not be read (${live.reason}). Read them before acting: vb read hq --label msg=rule`
    : live.rules.length === 0
    ? ""
    : `# Rules from ${owner}\n\n${live.rules.map((r) => `- ${r.text} (#${r.id}, ${r.scope})`).join("\n")}`

/**
 * Reads the owner's live rules for the org and `project` (the org only without one) for one launch.
 * A failed read is logged with `log` and still gives a section, so the agent starts and reads them itself.
 */
export const liveRules = (owner: string, project: string | undefined, log: (line: string) => Effect.Effect<void>) =>
  Effect.gen(function*() {
    const board = yield* Board
    return yield* board.rules(project).pipe(
      Effect.map((rules): LiveRules => ({ _tag: "Read", rules })),
      Effect.catch((e) => {
        const reason = `${e.reason}: ${e.message}`.slice(0, 300)
        return log(`could not read the rules: ${reason}`).pipe(Effect.as<LiveRules>({ _tag: "Unread", reason }))
      }),
      Effect.map((live) => rulesSection(owner, live)),
    )
  })

const compose = (org: string, rules: string, instructions: string, now: string) =>
  `${org}\n\n${rules === "" ? "" : `${rules}\n\n`}# Your role\n\n${instructions}\n\n# Now\n\n${now}`

export interface PromptInput {
  readonly org: string
  /** The rules section (`rulesSection`); empty for none. */
  readonly rules: string
  readonly instructions: string
  readonly profile: string
  readonly taskId: string
}

/** A worker's prompt: its task is already claimed for it. */
export const buildPrompt = (p: PromptInput): string =>
  compose(
    p.org,
    p.rules,
    p.instructions,
    `You already hold task #${p.taskId} (claimed for you as ${p.profile}). Read it and its whole thread: vb read ${p.taskId}. ` +
      `Finish with vb tasks complete or vb tasks fail, then exit.`,
  )

export interface EventPromptInput {
  readonly org: string
  /** The rules section (`rulesSection`); empty for none. */
  readonly rules: string
  readonly instructions: string
  readonly eventId: string
}

/** A lead's or the orchestrator's prompt for one board event. */
export const eventPrompt = (p: EventPromptInput): string =>
  compose(p.org, p.rules, p.instructions, `The event: vb read ${p.eventId}. One turn, then exit.`)
