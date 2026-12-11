/**
 * The phases (docs/design/phases.md, "Phases"), all from the machine's config folder
 * (`~/.config/agent-board/`), with nothing built in:
 *
 *     config.toml  [pipeline] order                      the phases' default order
 *                  [phases.<name>] takes, output, time_box   one table per phase
 *                  [intents.<intent>] meaning, goes_to, do    the six intents
 *     phases/<name>/prompt.md                            the phase's prompt
 *     phases/<name>/*.md                                 other files its prompt names (plan's prd.md)
 *     phases/<name>/skills/<skill>/SKILL.md              the phase's skills (skills.ts)
 *
 * `agent-board config init` writes them from the template (packages/cli/template/); `--update` adds
 * what a newer agent-board needs. A missing key or file is an error naming it, with that fix.
 *
 * Two prompts in one phase: a phase whose folder has a `project.md` uses it, in place of `prompt.md`,
 * for a task with no PRD Tasks row (no `ab.row`): review's `project.md` is the project's review,
 * which merges every row's PR; `prompt.md` is the review of one row's PR (runner `buildPhasePrompt`).
 *
 * A phase whose table or files do not load is kept in `broken` with the reason: only a session or
 * command that uses it fails. A folder under `phases/` with no table is skipped with a warning. A
 * phase never names an agent. Read with the agents config for every session, so an edit applies to
 * the next one.
 */
import { Effect, FileSystem, Path, Result, Schema } from "effect"
import { intentKinds, IntentsFile } from "@agent-board/protocol"
import { AgentsError, type Phase, PhaseFile, type PhaseSet, PipelineFile } from "@agent-board/runner"
import { phaseSkills } from "./skills.ts"
import { templateFiles, updateHint } from "./template.ts"

const { name: _name, ...phaseFields } = PhaseFile.fields

/** One `[phases.<name>]` table: a phase file without its name, which is the table's key. */
export const PhaseTable = Schema.Struct(phaseFields).annotate({
  description: "A phase: the record it takes, what it puts out, and how long a session may run. Its prompt is phases/<name>/prompt.md.",
})

/** The `[phases]` table: one table per phase. */
export const PhasesTable = Schema.Record(Schema.String, PhaseTable)

const failed = (reason: string) => new AgentsError({ reason })

const oneLine = (error: Schema.SchemaError) => error.message.replace(/\n\s*/g, " ")

const isTable = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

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
const folderNames = (dir: string) =>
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

/** One phase: its table in config.toml and its files in `phases/<name>/`. */
const loadPhase = (name: string, table: unknown, configPath: string, dir: string) =>
  Effect.gen(function*() {
    const path = yield* Path.Path
    const where = `${configPath} [phases.${name}]`
    if (table === undefined) return yield* failed(`${configPath} has no [phases.${name}]; ${updateHint}`)
    if (isTable(table) && "agent" in table) {
      return yield* failed(`phase ${name}: ${where} has an agent key; a phase never names its agent ([routes] picks it)`)
    }
    const decoded = Schema.decodeUnknownResult(PhaseTable)(table)
    if (Result.isFailure(decoded)) return yield* failed(`phase ${name}: ${where}: ${oneLine(decoded.failure)}; ${updateHint}`)
    const md = yield* readMarkdown(dir)
    // The files the template gives this phase are required: plan's prd.md, review's project.md.
    const needed = ["prompt.md", ...Object.keys(templateFiles).filter((f) => f.startsWith(`phases/${name}/`)).map((f) => path.basename(f))]
    const lacking = [...new Set(needed)].filter((file) => md[file] === undefined)
    if (lacking.length > 0) {
      return yield* failed(`phase ${name}: no ${lacking.map((file) => path.join(dir, file)).join(", ")}; ${updateHint}`)
    }
    const files = Object.fromEntries(
      Object.entries(md).filter(([file]) => file !== "prompt.md").map(([file, text]) => [file.slice(0, -".md".length), text]),
    )
    const phase: Phase = {
      config: { name, ...decoded.success },
      prompt: md["prompt.md"]!,
      files,
      skills: phaseSkills(name, path.dirname(path.dirname(dir))),
    }
    return phase
  })

/**
 * The phases, the pipeline's order and the intents, from the config file's data (`raw`, read from
 * `configPath`) and the `phases/` folder beside it.
 */
export const loadPhases = (
  raw: Record<string, unknown>,
  configPath: string,
): Effect.Effect<PhaseSet, AgentsError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const path = yield* Path.Path
    const phasesDir = path.join(path.dirname(configPath), "phases")
    if (raw.pipeline === undefined) return yield* failed(`${configPath} has no [pipeline] order; ${updateHint}`)
    const pipeline = Schema.decodeUnknownResult(PipelineFile)(raw.pipeline)
    if (Result.isFailure(pipeline)) return yield* failed(`${configPath} [pipeline]: ${oneLine(pipeline.failure)}; ${updateHint}`)

    const intentsTable = isTable(raw.intents) ? raw.intents : {}
    const noIntents = intentKinds.filter((k) => intentsTable[k] === undefined)
    if (noIntents.length > 0) {
      return yield* failed(`${configPath} has no ${noIntents.map((k) => `[intents.${k}]`).join(", ")}; ${updateHint}`)
    }
    const intents = Schema.decodeUnknownResult(IntentsFile)(intentsTable)
    if (Result.isFailure(intents)) return yield* failed(`${configPath} [intents]: ${oneLine(intents.failure)}; ${updateHint}`)

    const tables = isTable(raw.phases) ? raw.phases : {}
    const names = [...new Set([...pipeline.success.order, ...Object.keys(tables)])]
    for (const name of yield* folderNames(phasesDir)) {
      if (!names.includes(name)) {
        yield* Effect.logWarning(`skipped ${path.join(phasesDir, name)}: no [phases.${name}] in ${configPath}`)
      }
    }
    // A phase that does not load is kept with its reason; only a session or command using it fails.
    const phases: Record<string, Phase> = {}
    const broken: Record<string, string> = {}
    for (const name of names) {
      const loaded = yield* Effect.result(loadPhase(name, tables[name], configPath, path.join(phasesDir, name)))
      if (Result.isSuccess(loaded)) phases[name] = loaded.success
      else broken[name] = loaded.failure.reason
    }
    return { order: pipeline.success.order, phases, broken, intents: intents.success }
  })
