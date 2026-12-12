/** Every protocol service for one caller, over one board. */
import { type Effect, Layer } from "effect"
import type { Approval } from "./Approval.ts"
import { ApprovalLive, OwnerApprovalLive } from "./ApprovalLive.ts"
import { Board, type BoardConfig } from "./Board.ts"
import { Caller } from "./Caller.ts"
import type { Claims } from "./Claims.ts"
import { ClaimsLive, type ClaimsOptions } from "./ClaimsLive.ts"
import type { Entries } from "./Entries.ts"
import type { PlanRoutes } from "./PlanSummary.ts"
import type { TakeIn } from "./TakeIn.ts"
import { TakeInLive } from "./TakeInLive.ts"
import type { Classifier } from "./Intent.ts"
import { EntriesLive } from "./EntriesLive.ts"
import type { Read } from "./Read.ts"
import { ReadLive } from "./ReadLive.ts"
import type { Talk } from "./Talk.ts"
import { TalkLive } from "./TalkLive.ts"

/**
 * Talk, Read, Entries, Claims, Approval and TakeIn for this caller, plus the Board and Caller they
 * run on, over `fetch`. A classifier, when given, proposes an intent for each request the take-in watch takes in;
 * routes, when given, let the take-in watch approve a plan on the owner's plain reply (`OwnerApproval`).
 */
export const protocolLayer = (
  board: BoardConfig,
  caller: Caller["Service"],
  claims: ClaimsOptions = {},
  classifier?: Layer.Layer<Classifier>,
  routes?: Effect.Effect<PlanRoutes, string>,
): Layer.Layer<Talk | Read | Entries | Claims | Approval | TakeIn | Board | Caller> =>
  Layer.mergeAll(
    TalkLive,
    ReadLive,
    ClaimsLive(claims),
    ApprovalLive,
    TakeInLive.pipe(
      Layer.provide(classifier ?? Layer.empty),
      Layer.provide(routes === undefined ? Layer.empty : OwnerApprovalLive(routes)),
    ),
  ).pipe(
    Layer.provideMerge(EntriesLive),
    Layer.provideMerge(Layer.merge(Board.layerFetch({ from: caller.role, ...board }), Caller.layer(caller))),
  )
