/**
 * The web shell: reads the config serve.ts injected, mounts the DOM host on the page and runs
 * ui-app's Shell over the board as the owner. The token in the config is always the literal "proxy": serve.ts adds the real
 * one to every /board/* request, so the page never holds it.
 */
import { Effect } from "effect"
import { Program } from "@agent-board/ui-runtime"
import { appLayer, Shell } from "@agent-board/ui-app"
import * as DomHost from "./DomHost.ts"

/** What serve.ts injects as `window.__AGENT_BOARD__` (contract D's UiConfig). */
export interface WebConfig {
  readonly boardUrl: string
  readonly token: string
  readonly machine: string
  readonly projects: ReadonlyArray<string>
}

declare global {
  interface Window {
    __AGENT_BOARD__?: WebConfig
  }
}

const config: WebConfig = window.__AGENT_BOARD__ ?? { boardUrl: "/board", token: "proxy", machine: "web", projects: [] }
const host = DomHost.make(document.body)

Program.run(Shell, host).pipe(Effect.provide(appLayer(config)), Effect.scoped, Effect.runFork)
