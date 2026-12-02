import { Cause, Clock, Context, Duration, Effect, FiberMap, Hash, Layer, Option, PubSub, Queue, Semaphore, Stream } from "effect"
import type { Scope } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { Command, Invocation } from "./Command.ts"
import { type Component, type Effect as UpdateEffect, makeUpdate, resolveNext } from "./Component.ts"
import type { Host, HostEvent } from "./Host.ts"
import { clean, type H, type HandlerId, type Node } from "./Node.ts"
import { cacheKey, type Query } from "./Query.ts"

/** One thing the loop did, for a later inspector. */
export type TraceEvent =
  | { readonly _tag: "Message"; readonly instance: string; readonly message: unknown }
  | { readonly _tag: "Command"; readonly instance: string; readonly command: string }
  | { readonly _tag: "Render"; readonly tree: Node }

/** Where the loop publishes its trace. Provide `traceLayer` to record one. */
export class Trace extends Context.Service<Trace, PubSub.PubSub<TraceEvent>>()("@agent-board/ui-runtime/Trace") {}

export const traceLayer: Layer.Layer<Trace> = Layer.effect(Trace, PubSub.unbounded<TraceEvent>())

/** Every Message, Command and Render of the program running under the same `traceLayer`. */
export const trace: Stream.Stream<TraceEvent, never, Trace> = Stream.unwrap(
  Effect.gen(function*() {
    return Stream.fromPubSub(yield* Trace)
  })
)

type AnyComponent = Component<any, any, any, any>
type Event =
  | { readonly _tag: "Message"; readonly target: string; readonly message: () => unknown }
  | { readonly _tag: "Refresh" }
  /** A host dispatch, resolved against the handlers of the latest render; counts toward `processed` even when stale. */
  | { readonly _tag: "Host"; readonly target: string | undefined; readonly message: () => unknown }

/** A rendered component: its Model lives as long as its parent keeps rendering it under the same key. */
interface Instance {
  readonly id: string
  readonly component: AnyComponent
  props: unknown
  model: unknown
  /** The Providers above this instance, nearest last. */
  providers: ReadonlyMap<AnyComponent, Instance>
  readonly subscriptions: Set<string>
  readonly running: Map<Command<any, any, any>, number>
  readonly queues: Map<string, Semaphore.Semaphore>
}

interface Entry {
  readonly query: Query<any, any, any, any>
  readonly args: unknown
  result: AsyncResult.AsyncResult<unknown, unknown>
  fetchedAt: number
  fetching: boolean
  stale: boolean
  /** Bumped by every invalidate, so a run that was in flight when one arrived leaves the entry stale. */
  version: number
}

/** A started program: `settle` waits until the mailbox is empty and the loop is idle (for tests). */
export interface Running {
  readonly settle: Effect.Effect<void>
}

const failed = (what: string, cause: Cause.Cause<unknown>) => Effect.logError(`ui-runtime: ${what} failed`, cause)

const attempt = <A>(f: () => A): { ok: true; value: A } | { ok: false; cause: Cause.Cause<never> } => {
  try {
    return { ok: true, value: f() }
  } catch (defect) {
    return { ok: false, cause: Cause.die(defect) }
  }
}

/** Mounts the host and starts the loop in the current scope; returns once the first tree is rendered. */
export const start = Effect.fnUntraced(function*<Props, R>(
  root: Component<any, any, Props, R>,
  host: Host,
  props: Props
): Effect.fn.Return<Running, never, R | Scope.Scope> {
  const mailbox = yield* Queue.unbounded<Event>()
  const fibers = yield* FiberMap.make<string>()
  const tracer = yield* Effect.serviceOption(Trace)
  const instances = new Map<string, Instance>()
  const cache = new Map<string, Entry>()
  let handlers = new Map<HandlerId, { readonly target: string; readonly toMessage: (payload: unknown) => unknown }>()
  let busy = false
  let processed = 0
  let seq = 0
  let unique = 0

  // A message handler's id names the message it sends, so an id from an older tree never
  // reaches a different message when auto keys shift; an unchanged handler keeps its id.
  const fingerprint = (message: unknown): string => {
    try {
      const json = JSON.stringify(message)
      if (json !== undefined) return (Hash.string(json) >>> 0).toString(36)
    } catch {
      // not JSON: fall through to an id that is never reused
    }
    return `u${unique++}`
  }

  const publish = (event: TraceEvent) =>
    Option.match(tracer, { onNone: () => Effect.void, onSome: (pubsub) => PubSub.publish(pubsub, event) })
  const deliver = (target: string, message: () => unknown) =>
    Queue.offerUnsafe(mailbox, { _tag: "Message", target, message })

  const { render } = yield* host.mount((event: HostEvent) => {
    const handler = handlers.get(event.handler)
    Queue.offerUnsafe(mailbox, {
      _tag: "Host",
      target: handler?.target,
      message: () => handler!.toMessage(event.payload)
    })
  })

  const instance = (id: string, component: AnyComponent, props: unknown, providers: Instance["providers"]) => {
    const existing = instances.get(id)
    if (existing && existing.component === component) {
      existing.props = props
      existing.providers = providers
      return existing
    }
    const created: Instance = {
      id,
      component,
      props,
      model: component.init(props),
      providers,
      subscriptions: new Set(),
      running: new Map(),
      queues: new Map()
    }
    instances.set(id, created)
    return created
  }

  // view: builds the whole tree, registering handlers and the queries each component reads.
  const view = (now: number) => {
    const seen = new Set<string>()
    const next = new Map<HandlerId, { target: string; toMessage: (payload: unknown) => unknown }>()
    const fetches: Array<Entry> = []
    const errors: Array<[string, Cause.Cause<never>]> = []

    const draw = (inst: Instance): Node => {
      seen.add(inst.id)
      let auto = 0
      const key = (spec: { key?: string; testId?: string }, kind: string) => spec.key ?? spec.testId ?? `${kind}${auto++}`
      const handle = (nodeKey: string, slot: string, toMessage: (payload: unknown) => unknown) => {
        const id = `${inst.id}#${nodeKey}.${slot}` as HandlerId
        next.set(id, { target: inst.id, toMessage })
        return id
      }
      const queries: Record<string, AsyncResult.AsyncResult<unknown, unknown>> = {}
      for (const [name, spec] of Object.entries(inst.component.queries ?? {})) {
        const args = spec.args(inst.model, inst.props)
        const k = cacheKey(spec.query, args)
        let entry = cache.get(k)
        if (!entry) {
          entry = { query: spec.query, args, result: AsyncResult.initial(true), fetchedAt: now, fetching: false, stale: true, version: 0 }
          cache.set(k, entry)
        }
        const expired = entry.query.staleTime !== undefined && now - entry.fetchedAt >= Duration.toMillis(entry.query.staleTime)
        if (!entry.fetching && (entry.stale || expired)) {
          entry.fetching = true
          entry.result = AsyncResult.waiting(entry.result)
          fetches.push(entry)
        }
        queries[name] = entry.result
      }
      const reads: Record<string, unknown> = {}
      for (const [name, provider] of Object.entries(inst.component.reads ?? {})) {
        const p = inst.providers.get(provider)
        reads[name] = p ? p.component.shares!(p.model, p.props) : undefined
      }
      const below = inst.component.shares ? new Map(inst.providers).set(inst.component, inst) : inst.providers
      const h: H<unknown> = {
        stack: ({ direction = "column", ...spec }, children) =>
          clean({ kind: "stack", ...spec, key: key(spec, "stack"), direction, children }),
        text: ({ role = "body", ...spec }, text) => clean({ kind: "text", ...spec, key: key(spec, "text"), role, text }),
        button: ({ onPress, ...spec }) => {
          const k = key(spec, "button")
          return clean({ kind: "button", ...spec, key: k, onPress: handle(k, `press:${fingerprint(onPress)}`, () => onPress) })
        },
        field: ({ onInput, onSubmit, ...spec }) => {
          const k = key(spec, "field")
          return clean({
            kind: "field",
            ...spec,
            key: k,
            onInput: handle(k, "input", (payload) => onInput(String((payload as { value?: unknown } | undefined)?.value ?? ""))),
            onSubmit: onSubmit === undefined ? undefined : handle(k, `submit:${fingerprint(onSubmit)}`, () => onSubmit)
          })
        },
        list: (spec, children) => clean({ kind: "list", ...spec, key: key(spec, "list"), children }),
        row: ({ onPress, ...spec }, children) => {
          const k = key(spec, "row")
          return clean({ kind: "row", ...spec, key: k, onPress: onPress === undefined ? undefined : handle(k, `press:${fingerprint(onPress)}`, () => onPress), children })
        },
        badge: (spec) => clean({ kind: "badge", ...spec, key: key(spec, "badge") }),
        split: (spec) => clean({ kind: "split", ...spec, key: key(spec, "split") }),
        empty: (spec) => clean({ kind: "empty", ...spec, key: key(spec, "empty") }),
        child: (component, props, childKey) => {
          const made = attempt(() => instance(`${inst.id}/${childKey}`, component, props, below))
          if (!made.ok) {
            errors.push([`init of ${component.name}`, made.cause])
            return { kind: "empty", key: childKey, text: `${component.name} failed` }
          }
          return draw(made.value)
        },
        queries,
        reads,
        isRunning: (command) => (inst.running.get(command) ?? 0) > 0
      }
      const drawn = attempt(() => inst.component.view(h, inst.model, inst.props))
      if (drawn.ok) return drawn.value
      errors.push([`view of ${inst.component.name}`, drawn.cause])
      return { kind: "empty", key: inst.id, text: `${inst.component.name} failed` }
    }

    const tree = draw(instances.get("root")!)
    return { tree, seen, handlers: next, fetches, errors }
  }

  const fetch = (entry: Entry) => {
    const version = entry.version
    return entry.query.run(entry.args).pipe(
      Effect.exit,
      Effect.flatMap((exit) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          entry.result = AsyncResult.fromExitWithPrevious(exit, Option.some(entry.result))
          entry.fetchedAt = now
          entry.fetching = false
          entry.stale = entry.version !== version
          Queue.offerUnsafe(mailbox, { _tag: "Refresh" })
        })
      ),
      FiberMap.run(fibers, `query:${cacheKey(entry.query, entry.args)}`)
    )
  }

  const dropInstance = Effect.fnUntraced(function*(id: string) {
    instances.delete(id)
    const owned = [...fibers].map(([key]) => key).filter((key) => key.startsWith(`${id}|`))
    for (const key of owned) yield* FiberMap.remove(fibers, key)
  })

  const syncSubscriptions = Effect.fnUntraced(function*(inst: Instance) {
    const listed = attempt(() => (inst.component.subscriptions?.(inst.model, inst.props) ?? []).filter((s) => s !== false))
    if (!listed.ok) return yield* failed(`subscriptions of ${inst.component.name}`, listed.cause)
    const keys = new Set(listed.value.map((s) => s.key))
    for (const key of inst.subscriptions) {
      if (keys.has(key)) continue
      inst.subscriptions.delete(key)
      yield* FiberMap.remove(fibers, `${inst.id}|sub|${key}`)
    }
    for (const sub of listed.value) {
      if (inst.subscriptions.has(sub.key)) continue
      inst.subscriptions.add(sub.key)
      yield* Stream.runForEach(sub.stream, (message) => Effect.sync(() => deliver(inst.id, () => message))).pipe(
        Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.void : failed(`subscription ${sub.key}`, cause)),
        FiberMap.run(fibers, `${inst.id}|sub|${sub.key}`)
      )
    }
  })

  const runCommand = Effect.fnUntraced(function*(inst: Instance, invocation: Invocation) {
    const { command, args } = invocation
    yield* publish({ _tag: "Command", instance: inst.id, command: command.key })
    inst.running.set(command, (inst.running.get(command) ?? 0) + 1)
    let work: Effect.Effect<void, never, any> = command.run(...args).pipe(
      Effect.flatMap((message) => Effect.sync(() => deliver(inst.id, () => message))),
      Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.void : failed(`command ${command.key}`, cause)),
      Effect.ensuring(Effect.sync(() => inst.running.set(command, (inst.running.get(command) ?? 1) - 1)))
    )
    if (command.overlap === "queue") {
      let queue = inst.queues.get(command.key)
      if (!queue) inst.queues.set(command.key, queue = Semaphore.makeUnsafe(1))
      work = Semaphore.withPermit(queue, work)
    }
    const key = command.overlap === "switch" ? `${inst.id}|cmd|${command.key}` : `${inst.id}|run|${seq++}`
    yield* FiberMap.run(fibers, key, work)
  })

  const apply = Effect.fnUntraced(function*(inst: Instance, effect: UpdateEffect) {
    switch (effect._tag) {
      case "Run":
        return yield* runCommand(inst, effect.invocation)
      case "Send": {
        const provider = inst.providers.get(effect.provider)
        if (!provider) return yield* Effect.logWarning(`ui-runtime: no ${effect.provider.name} above ${inst.id}`)
        return deliver(provider.id, () => effect.message)
      }
      case "Invalidate":
        for (const [k, entry] of cache) {
          if (entry.query === effect.query && (effect.args === undefined || k === cacheKey(effect.query, effect.args))) {
            entry.stale = true
            entry.version++
          }
        }
    }
  })

  const refresh = Effect.fnUntraced(function*() {
    const drawn = view(yield* Clock.currentTimeMillis)
    for (const [what, cause] of drawn.errors) yield* failed(what, cause)
    for (const id of [...instances.keys()]) if (!drawn.seen.has(id)) yield* dropInstance(id)
    for (const inst of instances.values()) yield* syncSubscriptions(inst)
    for (const entry of drawn.fetches) yield* fetch(entry)
    handlers = drawn.handlers
    yield* publish({ _tag: "Render", tree: drawn.tree })
    yield* render(drawn.tree, { processed })
  })

  const handleMessage = Effect.fnUntraced(function*(target: string, thunk: () => unknown) {
    const inst = instances.get(target)
    if (!inst) return
    const message = attempt(thunk)
    if (!message.ok) return yield* failed(`handler of ${inst.component.name}`, message.cause)
    yield* publish({ _tag: "Message", instance: inst.id, message: message.value })
    const next = attempt(() => resolveNext(inst.component.update(makeUpdate(inst.model, inst.props), message.value)))
    if (!next.ok) {
      return yield* failed(`update of ${inst.component.name} on ${(message.value as { _tag?: string })._tag}`, next.cause)
    }
    inst.model = next.value.model
    for (const effect of next.value.effects) yield* apply(inst, effect)
  })

  // A host event counts as processed once its update has run; the render that follows carries the new count.
  const step = Effect.fnUntraced(function*(event: Event) {
    if (event._tag === "Message") {
      if (!instances.has(event.target)) return
      yield* handleMessage(event.target, event.message)
    } else if (event._tag === "Host") {
      if (event.target !== undefined) yield* handleMessage(event.target, event.message)
      processed++
    }
    yield* refresh()
  })

  const rootInstance = attempt(() => instance("root", root, props, new Map()))
  if (!rootInstance.ok) return yield* Effect.die(Cause.squash(rootInstance.cause))
  yield* refresh()
  yield* Queue.take(mailbox).pipe(
    Effect.tap(() => Effect.sync(() => (busy = true))),
    Effect.flatMap(step),
    Effect.ensuring(Effect.sync(() => (busy = false))),
    Effect.forever,
    Effect.forkScoped
  )

  const settle = Effect.gen(function*() {
    let quiet = 0
    while (quiet < 5) {
      yield* Effect.yieldNow
      quiet = busy || Queue.sizeUnsafe(mailbox) > 0 ? 0 : quiet + 1
    }
  })
  return { settle }
})

/**
 * Contract B's loop: mounts the host, runs the root Component, and never returns.
 * It runs in its own scope, so interrupting it unmounts the host and ends every fiber it forked.
 */
export const run = <Props, R>(
  root: Component<any, any, Props, R>,
  host: Host,
  ...props: Props extends void ? [] : [props: Props]
): Effect.Effect<never, never, Exclude<R, Scope.Scope>> =>
  Effect.scoped(Effect.andThen(start(root, host, props[0] as Props), Effect.never))
