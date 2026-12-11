/**
 * Writing a secret to 1Password, for `token new --op` and `token rotate --op`: the value goes to
 * `op` on stdin as an item JSON template, never in argv (where `ps` shows it), and never into a
 * message. An item that exists gets the field set (added if missing) with `op item edit`; a missing
 * item is made with `op item create`, as an API Credential.
 */
import { Effect, Redacted, Result } from "effect"

/** One `op` run: its exit code and output. stdout may hold secrets; only stderr is ever quoted. */
export type OpRun = (argv: ReadonlyArray<string>, stdin?: string) => Effect.Effect<{ exitCode: number; stdout: string; stderr: string }>

/** The real `op`, found on the PATH. */
export const systemOp: OpRun = (argv, stdin) =>
  Effect.promise(async () => {
    const op = Bun.which("op")
    if (op === null) return { exitCode: 127, stdout: "", stderr: "op (the 1Password CLI) is not installed or not on the PATH" }
    try {
      // op reads a template from stdin only when stdin is a pipe (a FIFO); Bun hands a child a socket,
      // which op ignores while exiting 0 (seen 2026-12-11, op 2.43.0). `cat |` puts a real pipe between.
      const command = stdin === undefined ? [op, ...argv] : ["/bin/sh", "-c", "cat | \"$0\" \"$@\"", op, ...argv]
      const child = Bun.spawn(command, { stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" })
      const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      return { exitCode, stdout, stderr }
    } catch (e) {
      return { exitCode: 127, stdout: "", stderr: e instanceof Error ? e.message : "could not run op" }
    }
  })

/** `op://vault/item/field` split, or why it is not one. */
export const parseOpRef = (ref: string): Result.Result<{ vault: string; item: string; field: string }, string> => {
  const parts = ref.startsWith("op://") ? ref.slice(5).split("/") : []
  if (parts.length !== 3 || parts.some((p) => p === "")) return Result.fail(`--op must look like op://vault/item/field, not ${JSON.stringify(ref)}`)
  const [vault, item, field] = parts as [string, string, string]
  return Result.succeed({ vault, item, field })
}

type Field = { id?: string; label?: string; type?: string; value?: unknown; [k: string]: unknown }

/** op's first non-empty stderr line, for a message; it never holds a field's value. */
const said = (stderr: string) => stderr.split("\n").find((l) => l.trim() !== "")?.trim().slice(0, 300) ?? "no output"

/**
 * Put `value` at `ref` in 1Password. Fails with a reason naming the reference, never the value.
 */
export const writeOpSecret = (
  ref: string,
  value: Redacted.Redacted<string>,
  options: { readonly account?: string | undefined; readonly run?: OpRun } = {},
): Effect.Effect<void, string> =>
  Effect.gen(function*() {
    const run = options.run ?? systemOp
    const parsed = parseOpRef(ref)
    if (Result.isFailure(parsed)) return yield* Effect.fail(parsed.failure)
    const { vault, item, field } = parsed.success
    const account = options.account === undefined ? [] : ["--account", options.account]
    const got = yield* run(["item", "get", item, "--vault", vault, "--format", "json", ...account])
    if (got.exitCode === 0) {
      let existing: { id?: string; fields?: Array<Field> }
      try {
        existing = JSON.parse(got.stdout)
      } catch {
        return yield* Effect.fail(`op item get ${item} did not print JSON, so ${ref} was not written`)
      }
      const fields = [...(existing.fields ?? [])]
      const at = fields.findIndex((f) => f.label === field || f.id === field)
      if (at === -1) fields.push({ label: field, type: "CONCEALED", value: Redacted.value(value) })
      else fields[at] = { ...fields[at], value: Redacted.value(value) }
      const edited = yield* run(["item", "edit", existing.id ?? item, "--vault", vault, ...account], JSON.stringify({ ...existing, fields }))
      if (edited.exitCode !== 0) return yield* Effect.fail(`could not write ${ref}: op item edit failed: ${said(edited.stderr)}`)
      // op item edit has exited 0 with the field missing after (seen 2026-12-11), so read it back.
      const after = yield* run(["item", "get", existing.id ?? item, "--vault", vault, "--format", "json", ...account])
      let landed = false
      try {
        const fieldsAfter: Array<Field> = JSON.parse(after.stdout).fields ?? []
        landed = fieldsAfter.some((f) => (f.label === field || f.id === field) && f.value === Redacted.value(value))
      } catch {
        landed = false
      }
      if (!landed) return yield* Effect.fail(`could not write ${ref}: op item edit succeeded but the field does not hold the new value; try again`)
      return
    }
    if (!/isn't an item|no item|not found|could not find/i.test(got.stderr)) {
      return yield* Effect.fail(`could not write ${ref}: op item get failed: ${said(got.stderr)}`)
    }
    const template = {
      title: item,
      category: "API_CREDENTIAL",
      fields: [{ ...(field === "credential" ? { id: "credential" } : {}), label: field, type: "CONCEALED", value: Redacted.value(value) }],
    }
    const made = yield* run(["item", "create", "--vault", vault, ...account, "-"], JSON.stringify(template))
    if (made.exitCode !== 0) return yield* Effect.fail(`could not write ${ref}: op item create failed: ${said(made.stderr)}`)
  })
