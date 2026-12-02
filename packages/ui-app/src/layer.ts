/** Every shell is this: the protocol as the owner, over one board, plus UiConfig. */
import { type Caller, protocolLayer, type Read, type Talk } from "@agent-board/protocol"
import { Layer, Option } from "effect"
import { UiConfig } from "./UiConfig.ts"

/** What Shell needs: exactly this, so shells and tests provide the same thing. */
export type coreLayer = Read | Talk | UiConfig

export const appLayer = (config: UiConfig["Service"]): Layer.Layer<Read | Talk | Caller | UiConfig> =>
  Layer.merge(
    protocolLayer(
      { url: config.boardUrl, token: config.token },
      { role: "owner", machine: config.machine, project: Option.none(), task: Option.none() },
    ),
    Layer.succeed(UiConfig, config),
  )
