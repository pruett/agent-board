/**
 * The template `agent-board config init` writes a machine's config folder from
 * (`~/.config/agent-board/`): `packages/cli/template/config.toml` and the phase files under
 * `packages/cli/template/phases/`. Embedded in the binary; never read at run time, where
 * agent-board reads only the machine's folder.
 */
import { Result } from "effect"
import configText from "../template/config.toml" with { type: "text" }
import planPrompt from "../template/phases/plan/prompt.md" with { type: "text" }
import planPrd from "../template/phases/plan/prd.md" with { type: "text" }
import buildPrompt from "../template/phases/build/prompt.md" with { type: "text" }
import verifyPrompt from "../template/phases/verify/prompt.md" with { type: "text" }
import reviewPrompt from "../template/phases/review/prompt.md" with { type: "text" }
import reviewProject from "../template/phases/review/project.md" with { type: "text" }
import learnPrompt from "../template/phases/learn/prompt.md" with { type: "text" }
import { parseToml } from "./toml.ts"

/** The template config.toml, as written (comments and the `#:schema` line included). */
export const templateConfigText: string = configText as unknown as string

/** The template config.toml as data. */
export const templateConfig: Readonly<Record<string, unknown>> = Result.getOrThrowWith(
  parseToml(templateConfigText),
  () => new Error("packages/cli/template/config.toml is not TOML"),
)

/** The template's other files, by their path in the folder. */
export const templateFiles: Readonly<Record<string, string>> = {
  "phases/plan/prompt.md": planPrompt,
  "phases/plan/prd.md": planPrd,
  "phases/build/prompt.md": buildPrompt,
  "phases/verify/prompt.md": verifyPrompt,
  "phases/review/prompt.md": reviewPrompt,
  "phases/review/project.md": reviewProject,
  "phases/learn/prompt.md": learnPrompt,
}

/** What a refusal about a missing key or file tells the owner to run. */
export const updateHint = "run agent-board config init --update"
