/**
 * The web shell: reads the config serve.ts injected, mounts the DOM host on the page and runs the
 * root component. The token in the config is always the literal "proxy": serve.ts adds the real
 * one to every /board/* request, so the page never holds it.
 */
import { Effect } from "effect"
import { Demo, Program } from "@agent-board/ui-runtime"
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

// ui-app switch: when @agent-board/ui-app lands, import { Shell, appLayer } from it and replace the next line with
//   Program.run(Shell, host).pipe(Effect.provide(appLayer(config)), Effect.scoped, Effect.runFork)
void config
Program.run(Demo, host).pipe(Effect.scoped, Effect.runFork)
