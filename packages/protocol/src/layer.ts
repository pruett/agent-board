/** Every protocol service for one caller, over one board. */
import { Layer } from "effect"
import type { Approval } from "./Approval.ts"
import { ApprovalLive } from "./ApprovalLive.ts"
import { Board, type BoardConfig } from "./Board.ts"
import { Caller } from "./Caller.ts"
import type { Claims } from "./Claims.ts"
import { ClaimsLive, type ClaimsOptions } from "./ClaimsLive.ts"
import type { Entries } from "./Entries.ts"
import type { Intake } from "./Intake.ts"
import { IntakeLive } from "./IntakeLive.ts"
import type { Classifier } from "./Intent.ts"
import { EntriesLive } from "./EntriesLive.ts"
import type { Read } from "./Read.ts"
import { ReadLive } from "./ReadLive.ts"
import type { Talk } from "./Talk.ts"
import { TalkLive } from "./TalkLive.ts"

/**
 * Talk, Read, Entries, Claims, Approval and Intake for this caller, plus the Board and Caller they
 * run on, over `fetch`. A classifier, when given, proposes an intent for each request the intake takes in.
 */
export const protocolLayer = (
  board: BoardConfig,
  caller: Caller["Service"],
  claims: ClaimsOptions = {},
  classifier?: Layer.Layer<Classifier>,
): Layer.Layer<Talk | Read | Entries | Claims | Approval | Intake | Board | Caller> =>
  Layer.mergeAll(
    TalkLive,
    ReadLive,
    ClaimsLive(claims),
    ApprovalLive,
    classifier === undefined ? IntakeLive : IntakeLive.pipe(Layer.provide(classifier)),
  ).pipe(
    Layer.provideMerge(EntriesLive),
    Layer.provideMerge(Layer.merge(Board.layerFetch({ from: caller.role, ...board }), Caller.layer(caller))),
  )
