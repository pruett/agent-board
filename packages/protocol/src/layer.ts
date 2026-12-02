/** Every protocol service for one caller, over one board. */
import { Layer } from "effect"
import { Board, type BoardConfig } from "./Board.ts"
import { Caller } from "./Caller.ts"
import type { Claims } from "./Claims.ts"
import { ClaimsLive, type ClaimsOptions } from "./ClaimsLive.ts"
import type { Entries } from "./Entries.ts"
import type { Intake } from "./Intake.ts"
import { IntakeLive } from "./IntakeLive.ts"
import { EntriesLive } from "./EntriesLive.ts"
import type { Read } from "./Read.ts"
import { ReadLive } from "./ReadLive.ts"
import type { Talk } from "./Talk.ts"
import { TalkLive } from "./TalkLive.ts"

/** Talk, Read, Entries, Claims and Intake for this caller, plus the Board and Caller they run on, over `fetch`. */
export const protocolLayer = (
  board: BoardConfig,
  caller: Caller["Service"],
  claims: ClaimsOptions = {},
): Layer.Layer<Talk | Read | Entries | Claims | Intake | Board | Caller> =>
  Layer.mergeAll(TalkLive, ReadLive, EntriesLive, ClaimsLive(claims), IntakeLive).pipe(
    Layer.provideMerge(Layer.merge(Board.layerFetch({ from: caller.role, ...board }), Caller.layer(caller))),
  )
