import { expect, test } from "bun:test"
import { Effect } from "effect"
import * as PipeHost from "../apps/macos/core/PipeHost.ts"

const beforeSource = Bun.spawnSync(["git", "show", "7fe0da627^:apps/macos/core/PipeHost.ts"]).stdout.toString()
const beforeCode = new Bun.Transpiler({ loader: "ts" }).transformSync(beforeSource.replace('from "effect"', `from ${JSON.stringify(Bun.resolveSync("effect", import.meta.dir))}`))
const before = await import(`data:text/javascript;base64,${Buffer.from(beforeCode).toString("base64")}`)

async function* chunks(bytes: Uint8Array, at: number) {
  yield bytes.slice(0, at)
  yield bytes.slice(at)
}
const collect = async (input: AsyncIterable<string>) => {
  const output: string[] = []
  for await (const line of input) output.push(line)
  return output
}

test("partial final UTF-8 line matches the parent at every byte split", async () => {
  for (const text of ['{"t":"event","handler":"🐈"}', 'one\r\ntwo\nlast', 'first\n\n  \nlast', 'last\r\n', '\ufefflast', 'last']) {
    const bytes = new TextEncoder().encode(text)
    for (let at = 0; at <= bytes.length; at++) {
      expect(await collect(PipeHost.lines(chunks(bytes, at)))).toEqual(await collect(before.lines(chunks(bytes, at))))
    }
  }
})

test("carriage return JSON whitespace does not split and discard an event", async () => {
  const text = '{"t":"event",\r"handler":"press"}\n'
  const bytes = new TextEncoder().encode(text)
  const expected = await collect(before.lines(chunks(bytes, 15)))
  const actual = await collect(PipeHost.lines(chunks(bytes, 15)))
  console.log("parent lines:", JSON.stringify(expected), "current lines:", JSON.stringify(actual))
  const received: unknown[][] = []
  for (const implementation of [before, PipeHost]) {
    const events: unknown[] = []
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const pipe = yield* implementation.make(implementation.lines(chunks(bytes, 15)), () => {})
      yield* pipe.host.mount((event: unknown) => events.push(event))
      yield* pipe.stopped
    })))
    received.push(events)
  }
  console.log("parent events:", JSON.stringify(received[0]), "current events:", JSON.stringify(received[1]))
  expect(received[1]).toEqual(received[0])
})

test("outgoing messages retain the parent's exact bytes", async () => {
  async function* empty() {}
  const tree = { kind: "text", key: "k", text: "🐈\r\n<雪>", role: "body" } as const
  const outputs: string[][] = []
  for (const implementation of [before, PipeHost]) {
    const written: string[] = []
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const host = yield* implementation.make(empty(), (s: string) => written.push(s))
      const mounted = yield* host.host.mount(() => {})
      yield* mounted.render(tree, { processed: 123 })
      yield* host.title("🐈\nTitle")
      yield* host.stopped
    })))
    outputs.push(written)
  }
  expect(outputs[1]).toEqual(outputs[0])
})
