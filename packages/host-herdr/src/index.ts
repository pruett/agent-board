/** The herdr host: a placeholder that fails every call until it is built. */
import { Effect, Layer } from "effect"
import { Host, HostError } from "@agent-board/runner"

const notImplemented = (operation: string) =>
  Effect.fail(new HostError({ host: "herdr", operation, reason: "not implemented" }))

/** The herdr Host; every call fails with HostError("not implemented") for now. */
export const layer: Layer.Layer<Host> = Layer.succeed(
  Host,
  Host.of({
    start: () => notImplemented("start"),
    status: () => notImplemented("status"),
    stop: () => notImplemented("stop"),
    show: () => notImplemented("show"),
  }),
)
