/** Embedded skill guides (single source of truth with `skill/`) and version. */
import skill from "../../../skill/SKILL.md" with { type: "text" }
import phaseBuild from "../../../skill/phase-build/SKILL.md" with { type: "text" }
import phaseLearn from "../../../skill/phase-learn/SKILL.md" with { type: "text" }
import phasePlan from "../../../skill/phase-plan/SKILL.md" with { type: "text" }
import phaseReviewClosing from "../../../skill/phase-review/closing.md" with { type: "text" }
import phaseReview from "../../../skill/phase-review/SKILL.md" with { type: "text" }
import phaseVerify from "../../../skill/phase-verify/SKILL.md" with { type: "text" }
import pkg from "../package.json" with { type: "json" }

export const skillDoc: string = skill

/** The phase skills `skill setup` installs beside the `agent-board` skill, in phase order. */
export const phaseDocs: ReadonlyArray<readonly [name: string, doc: string]> = [
  ["phase-plan", phasePlan],
  ["phase-build", phaseBuild],
  ["phase-verify", phaseVerify],
  ["phase-review", phaseReview],
  ["phase-learn", phaseLearn],
]

/** Every guide `skill show <name>` prints. */
export const guides: ReadonlyMap<string, string> = new Map([
  ["agent-board", skill],
  ...phaseDocs,
  ["phase-review-closing", phaseReviewClosing],
])

const commit = process.env.AGENT_BOARD_COMMIT
export const version: string = commit ? `${pkg.version} (${commit})` : pkg.version
