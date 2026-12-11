/**
 * The org rules doc (`context/org`, key `rules`): standing rules and org-wide notes, versioned like
 * a PRD. `rules show` prints it; `rules update` replaces it on the version read. In remote mode they
 * go to the gateway's `rules_show` and `rules_update` (the owner's: an owner token only).
 */
import { Effect } from "effect"
import { Command, Flag } from "effect/cli"
import type { Scope } from "@agent-board/protocol"
import { json } from "../io.ts"
import { callGateway } from "../remote.ts"
import { reasonFlag, showDoc, updateDoc, versionFlag } from "./prd.ts"

const org = Effect.succeed<Scope>("org")

export const rulesShow = Command.make(
  "show",
  { json },
  Effect.fn(function*({ json }) {
    yield* showDoc(org, json, (r) => callGateway(r, "rules_show", {}))
  }),
).pipe(Command.withDescription("The org rules doc: its text, and its version (on stderr; in --json)"))

export const rulesUpdate = Command.make(
  "update",
  {
    reason: reasonFlag,
    file: Flag.String("file").pipe(Flag.withDescription("The file whose text becomes the rules doc")),
    version: versionFlag,
    json,
  },
  Effect.fn(function*({ reason, file, version, json }) {
    yield* updateDoc(org, { file, version, reason, json }, (r, text, why) => callGateway(r, "rules_update", { text, version, reason: why }))
  }),
).pipe(Command.withDescription("Replace the org rules doc with a file's text; running tasks are told"))

export const rules = Command.make("rules").pipe(
  Command.withDescription("The org rules doc: standing rules every agent gets, versioned"),
  Command.withSubcommands([rulesShow, rulesUpdate]),
)
