/**
 * The lead and orchestrator programs: who they are, what wakes them, and the prompt per event.
 * Their rules and role settings resolve from `org/` at launch; a bad file stops them there. The
 * owner's live rules are read from the board per event, so a rule posted or retired applies from the
 * next event on.
 */
import { Effect } from "effect"
import { loadOrg, resolveRole } from "./org.ts"
import { eventPrompt, liveRules } from "./prompt.ts"
import type { Executables } from "./roles.ts"
import { leadTriggers, orchestratorTriggers, type WatchConfig } from "./watch.ts"
import { say } from "./worker.ts"

export interface ProgramOptions {
  readonly repo: string
  readonly waitSeconds: number
  readonly exe: Executables
}

const coordinator = Effect.fnUntraced(function*(
  name: "lead" | "orchestrator",
  profile: string,
  values: Readonly<Record<string, string>> & { readonly owner: string },
  project?: string,
) {
  const org = yield* loadOrg(values, { project })
  const role = yield* resolveRole(name, values, { project })
  return {
    role,
    prompt: (eventId: string) =>
      liveRules(values.owner, project, (line) => say(profile, line)).pipe(
        Effect.map((rules) => eventPrompt({ org, rules, instructions: role.instructions, eventId })),
      ),
  }
})

export const leadProgram = (project: string, owner: string, options: ProgramOptions) =>
  Effect.gen(function*() {
    const lead = yield* coordinator("lead", `lead-${project}`, { owner, project, repo: options.repo }, project)
    return {
      ...options,
      profile: `lead-${project}`,
      role: lead.role,
      triggers: leadTriggers(project),
      prompt: (event) => lead.prompt(event.messageId),
    } satisfies WatchConfig
  })

export const orchestratorProgram = (owner: string, options: ProgramOptions) =>
  Effect.gen(function*() {
    const orchestrator = yield* coordinator("orchestrator", "orchestrator", { owner, repo: options.repo })
    return {
      ...options,
      profile: "orchestrator",
      role: orchestrator.role,
      triggers: orchestratorTriggers(owner),
      prompt: (event) => orchestrator.prompt(event.messageId),
    } satisfies WatchConfig
  })
