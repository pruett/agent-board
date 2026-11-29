/**
 * The prompt a fresh agent starts with: the org rules (`org/org.md`), its role file
 * (`org/roles/<role>.md`), both filled at launch, then the one thing to act on now.
 */

const compose = (org: string, instructions: string, now: string) => `${org}\n\n# Your role\n\n${instructions}\n\n# Now\n\n${now}`

export interface PromptInput {
  readonly org: string
  readonly instructions: string
  readonly profile: string
  readonly taskId: string
}

/** A worker's prompt: its task is already claimed for it. */
export const buildPrompt = (p: PromptInput): string =>
  compose(
    p.org,
    p.instructions,
    `You already hold task #${p.taskId} (claimed for you as ${p.profile}). Read it and its whole thread: vb read ${p.taskId}. ` +
      `Finish with vb tasks complete or vb tasks fail, then exit.`,
  )

export interface EventPromptInput {
  readonly org: string
  readonly instructions: string
  readonly eventId: string
}

/** A lead's or the orchestrator's prompt for one board event. */
export const eventPrompt = (p: EventPromptInput): string =>
  compose(p.org, p.instructions, `The event: vb read ${p.eventId}. One turn, then exit.`)
