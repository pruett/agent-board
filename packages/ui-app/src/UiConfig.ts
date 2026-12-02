/** Contract D: what a shell hands the core. The shell is the only code that knows where the token comes from. */
import { Context } from "effect"

export class UiConfig extends Context.Service<UiConfig, {
  readonly boardUrl: string
  /** "proxy" on the web: the page never holds a real token. */
  readonly token: string
  readonly machine: string
  /** The projects the sidebar starts with; more appear as the board names them. */
  readonly projects: ReadonlyArray<string>
}>()("@agent-board/ui-app/UiConfig") {}
