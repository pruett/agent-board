/**
 * The phases (docs/design/phases.md, "Phases"): each a folder with `phase.toml`, `prompt.md` and any
 * other Markdown files its prompt names (plan's `prd.md`), the pipeline's order in
 * `pipeline.toml`, and the intents in `intents.toml`. Shipped in the binary from `packages/cli/phases/`
 * (and `packages/protocol/intents.toml`); the machine's files in `~/.config/agent-board/` win over
 * them:
 *
 *     phases/<name>/phase.toml   merged over the shipped one key by key
 *     phases/<name>/*.md         each replaces the shipped file of that name
 *     phases/<name>/skills/<skill>/SKILL.md   the phase's skills, over the shipped ones (skills.ts)
 *     pipeline.toml              merged key by key (so `order` is replaced whole)
 *     intents.toml               merged key by key, per intent
 *
 * Two prompts in one phase: a phase whose folder has a `project.md` uses it, in place of `prompt.md`,
 * for a task with no PRD Tasks row (no `ab.row`): review's `project.md` is the project's review,
 * which merges every row's PR; `prompt.md` is the review of one row's PR (runner `buildPhasePrompt`).
 *
 * A folder under `phases/` that ships with nothing is a new phase when it has a phase.toml (it needs a
 * prompt.md too); one without is skipped with a warning. A phase whose files do not load is kept in
 * `broken` with the reason: only a session or command that uses it fails. A phase.toml never names
 * an agent. Read with the agents config for every session, so an edit applies to the next one.
 */
import { Effect, FileSystem, Path, Result, Schema } from "effect"
import { builtInIntents, IntentsFile } from "@agent-board/protocol"
import { AgentsError, mergeLayers, type Phase, PhaseFile, type PhaseSet, PipelineFile } from "@agent-board/runner"
import pipelineToml from "../phases/pipeline.toml" with { type: "toml" }
import planToml from "../phases/plan/phase.toml" with { type: "toml" }
import planPrompt from "../phases/plan/prompt.md" with { type: "text" }
import planPrd from "../phases/plan/prd.md" with { type: "text" }
import buildToml from "../phases/build/phase.toml" with { type: "toml" }
import buildPrompt from "../phases/build/prompt.md" with { type: "text" }
import verifyToml from "../phases/verify/phase.toml" with { type: "toml" }
import verifyPrompt from "../phases/verify/prompt.md" with { type: "text" }
import reviewToml from "../phases/review/phase.toml" with { type: "toml" }
import reviewPrompt from "../phases/review/prompt.md" with { type: "text" }
import reviewProject from "../phases/review/project.md" with { type: "text" }
import learnToml from "../phases/learn/phase.toml" with { type: "toml" }
import learnPrompt from "../phases/learn/prompt.md" with { type: "text" }
import { phaseSkills } from "./skills.ts"
import { parseToml } from "./toml.ts"

/** One shipped phase: its phase.toml as data and its Markdown files by name. */
interface Shipped {
  readonly toml: unknown
  readonly md: Readonly<Record<string, string>>
}

/** The shipped phases, by name. */
export const shippedPhases: Readonly<Record<string, Shipped>> = {
  plan: { toml: planToml, md: { "prompt.md": planPrompt, "prd.md": planPrd } },
  build: { toml: buildToml, md: { "prompt.md": buildPrompt } },
  verify: { toml: verifyToml, md: { "prompt.md": verifyPrompt } },
  review: { toml: reviewToml, md: { "prompt.md": reviewPrompt, "project.md": reviewProject } },
  learn: { toml: learnToml, md: { "prompt.md": learnPrompt } },
}

/** The shipped pipeline.toml, as data. */
export const shippedPipeline: unknown = pipelineToml

const failed = (reason: string) => new AgentsError({ reason })

const oneLine = (error: Schema.SchemaError) => error.message.replace(/\n\s*/g, " ")

/** A TOML file as data; `{}` when there is none. */
const readToml = (path: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    if (!(yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false)))) return {}
    const text = yield* fs.readFileString(path).pipe(Effect.mapError((e) => failed(`could not read ${path}: ${e.message}`)))
    const parsed = parseToml(text)
    if (Result.isFailure(parsed)) return yield* failed(`${path} is not TOML`)
    return parsed.success
  })

/** The Markdown files in a folder, by name; none when there is no folder. */
const readMarkdown = (dir: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    if (!(yield* fs.exists(dir).pipe(Effect.orElseSucceed(() => false)))) return {}
    const names = (yield* fs.readDirectory(dir).pipe(Effect.mapError((e) => failed(`could not read ${dir}: ${e.message}`))))
      .filter((name) => name.endsWith(".md"))
    const out: Record<string, string> = {}
    for (const name of names) {
      out[name] = yield* fs.readFileString(path.join(dir, name)).pipe(
        Effect.mapError((e) => failed(`could not read ${path.join(dir, name)}: ${e.message}`)),
      )
    }
    return out
  })

/** The folders under the machine's `phases/`; none when it has none. */
const machinePhaseNames = (dir: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    if (!(yield* fs.exists(dir).pipe(Effect.orElseSucceed(() => false)))) return []
    const names = yield* fs.readDirectory(dir).pipe(Effect.mapError((e) => failed(`could not read ${dir}: ${e.message}`)))
    const out: Array<string> = []
    for (const name of names) {
      const info = yield* fs.stat(path.join(dir, name)).pipe(Effect.option)
      if (info._tag === "Some" && info.value.type === "Directory") out.push(name)
    }
    return out
  })

/** One phase: the shipped files with the machine's over them. */
const loadPhase = (name: string, dir: string) =>
  Effect.gen(function*() {
    const path = yield* Path.Path
    const shipped = shippedPhases[name]
    const tomlPath = path.join(dir, "phase.toml")
    const own = yield* readToml(tomlPath)
    if ("agent" in own) {
      return yield* failed(`phase ${name}: ${tomlPath} has an agent key; a phase never names its agent ([routes] in config.toml picks it)`)
    }
    const decoded = Schema.decodeUnknownResult(PhaseFile)(mergeLayers(shipped?.toml ?? {}, own))
    if (Result.isFailure(decoded)) return yield* failed(`phase ${name}: ${tomlPath}: ${oneLine(decoded.failure)}`)
    if (decoded.success.name !== name) {
      return yield* failed(`phase ${name}: ${tomlPath} names it ${decoded.success.name}; name and folder must match`)
    }
    const md = { ...shipped?.md, ...(yield* readMarkdown(dir)) }
    const prompt = md["prompt.md"]
    if (prompt === undefined) return yield* failed(`phase ${name}: no prompt.md in ${dir}`)
    const files = Object.fromEntries(
      Object.entries(md).filter(([file]) => file !== "prompt.md").map(([file, text]) => [file.slice(0, -".md".length), text]),
    )
    // Its skills: phases/<name>/skills/<skill>/SKILL.md, the machine's over the shipped ones.
    const skills = phaseSkills(name, path.dirname(path.dirname(dir)))
    const phase: Phase = { config: decoded.success, prompt, files, skills }
    return phase
  })

/**
 * The phases, the pipeline's order and the intents, from the shipped files and the machine's in
 * `dir` (the folder that holds config.toml).
 */
export const loadPhases = (dir: string): Effect.Effect<PhaseSet, AgentsError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* Path.Path
    const phasesDir = path.join(dir, "phases")
    const fs = yield* FileSystem.FileSystem
    const names = [...Object.keys(shippedPhases)]
    for (const name of yield* machinePhaseNames(phasesDir)) {
      if (names.includes(name)) continue
      // A folder that ships with nothing is a phase only when it has a phase.toml; anything else
      // there (drafts, notes) is skipped, never a reason to fail.
      if (yield* fs.exists(path.join(phasesDir, name, "phase.toml")).pipe(Effect.orElseSucceed(() => false))) names.push(name)
      else yield* Effect.logWarning(`skipped ${path.join(phasesDir, name)}: no phase.toml, and no phase ships by that name`)
    }
    // A phase that does not load is kept with its reason; only a session or command using it fails.
    const phases: Record<string, Phase> = {}
    const broken: Record<string, string> = {}
    for (const name of names) {
      const loaded = yield* Effect.result(loadPhase(name, path.join(phasesDir, name)))
      if (Result.isSuccess(loaded)) phases[name] = loaded.success
      else broken[name] = loaded.failure.reason
    }

    const pipelinePath = path.join(dir, "pipeline.toml")
    const pipeline = Schema.decodeUnknownResult(PipelineFile)(mergeLayers(shippedPipeline, yield* readToml(pipelinePath)))
    if (Result.isFailure(pipeline)) return yield* failed(`${pipelinePath}: ${oneLine(pipeline.failure)}`)
    const unknown = pipeline.success.order.filter((name) => phases[name] === undefined && broken[name] === undefined)
    if (unknown.length > 0) return yield* failed(`${pipelinePath}: order names no such phase: ${unknown.join(", ")}`)

    const intentsPath = path.join(dir, "intents.toml")
    const intents = Schema.decodeUnknownResult(IntentsFile)(mergeLayers(builtInIntents, yield* readToml(intentsPath)))
    if (Result.isFailure(intents)) return yield* failed(`${intentsPath}: ${oneLine(intents.failure)}`)

    return { order: pipeline.success.order, phases, broken, intents: intents.success }
  })
