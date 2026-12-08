/**
 * TOML for the config file: parsing with Bun's built-in parser, and a writer that lays a value out
 * for a person to read. Bun.TOML.stringify writes every text on one line with `\n` escapes; this
 * writer puts a text with line breaks in a multi-line string (`'''literal'''` when it can, so
 * backslashes stay as typed), keeps arrays of plain values inline, and writes nested objects as
 * `[a.b]` tables after the plain keys. Comments can go above any key or table, by its dotted path.
 */
import { Result } from "effect"

/** A TOML value as plain data. */
type Plain = Record<string, unknown>

const isTable = (v: unknown): v is Plain => typeof v === "object" && v !== null && !Array.isArray(v)

/** A TOML document as plain data; the failure never carries the text, which may hold a token. */
export const parseToml = (text: string): Result.Result<Plain, void> => {
  try {
    const parsed: unknown = Bun.TOML.parse(text)
    return isTable(parsed) ? Result.succeed(parsed) : Result.fail(undefined)
  } catch {
    return Result.fail(undefined)
  }
}

/** A key as TOML writes it: bare when it can be, else quoted. */
const key = (k: string): string => (/^[A-Za-z0-9_-]+$/.test(k) ? k : basic(k))

const controls = /[\u0000-\u0008\u000b-\u001f\u007f]/

/** A one-line basic string, `"…"`, with TOML's escapes. */
const basic = (s: string): string =>
  `"${
    s.replace(/[\\"\u0000-\u001f\u007f]/g, (c) => {
      switch (c) {
        case "\\":
          return "\\\\"
        case "\"":
          return "\\\""
        case "\n":
          return "\\n"
        case "\t":
          return "\\t"
        case "\r":
          return "\\r"
        default:
          return `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
      }
    })
  }"`

/** A text: multi-line when it has line breaks, literal when that keeps it as typed. */
const string = (s: string): string => {
  if (!s.includes("\n")) {
    return !s.includes("'") && !controls.test(s) && /["\\]/.test(s) ? `'${s}'` : basic(s)
  }
  // A literal multi-line string holds any text without control characters or `'''`; the line break
  // after the opening quotes is not part of the value.
  if (!controls.test(s) && !s.includes("'''") && !s.endsWith("'")) {
    return `'''\n${s}'''`
  }
  const escaped = s.replace(/[\\"\u0000-\u0009\u000b-\u001f\u007f]/g, (c) =>
    c === "\\" ? "\\\\" : c === "\"" ? "\\\"" : c === "\t" ? "\t" : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
  return `"""\n${escaped}"""`
}

/** A value on the right of `=`. Objects inside arrays are inline tables. */
const value = (v: unknown): string => {
  if (typeof v === "string") return string(v)
  if (typeof v === "number") return Number.isFinite(v) ? (Number.isInteger(v) ? v.toFixed(0) : String(v)) : v > 0 ? "inf" : v < 0 ? "-inf" : "nan"
  if (typeof v === "boolean") return String(v)
  if (v instanceof Date) return v.toISOString()
  if (Array.isArray(v)) return `[${v.filter((x) => x !== undefined && x !== null).map(value).join(", ")}]`
  if (isTable(v)) {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined && x !== null)
    return entries.length === 0 ? "{}" : `{ ${entries.map(([k, x]) => `${key(k)} = ${value(x)}`).join(", ")} }`
  }
  throw new Error(`TOML has no value for ${typeof v}`)
}

/** Options for `encodeToml`. */
export interface EncodeOptions {
  /** Lines written above the key or table at each dotted path (`""` for the top of the file). */
  readonly comments?: Readonly<Record<string, string>>
  /** A line written first, as is: `#:schema ./config.schema.json`. */
  readonly first?: string
}

/**
 * A value as a TOML document a person can read: each table's plain keys first, then its nested
 * tables as `[a.b]` sections in key order. `undefined` and `null` values are left out (TOML has no
 * null). Ends with one newline.
 */
export const encodeToml = (doc: Plain, options: EncodeOptions = {}): string => {
  const comments = options.comments ?? {}
  const out: Array<string> = []
  const comment = (path: string) => {
    const text = comments[path]
    if (text !== undefined) for (const line of text.split("\n")) out.push(line === "" ? "#" : `# ${line}`)
  }
  if (options.first !== undefined) out.push(options.first)
  comment("")
  if (out.length > 0) out.push("")
  let pending = false
  const walk = (table: Plain, path: ReadonlyArray<string>) => {
    const entries = Object.entries(table).filter(([, v]) => v !== undefined && v !== null)
    const plain = entries.filter(([, v]) => !isTable(v))
    const tables = entries.filter(([, v]) => isTable(v)) as Array<[string, Plain]>
    const dotted = path.join(".")
    if (path.length > 0) {
      // A table holding only tables is implied by their headers: its comment goes above the first.
      if (!pending && out.length > 0 && out[out.length - 1] !== "") out.push("")
      comment(dotted)
      pending = plain.length === 0 && tables.length > 0
      if (!pending) out.push(`[${path.map(key).join(".")}]`)
    }
    for (const [k, v] of plain) {
      const at = path.length === 0 ? k : `${dotted}.${k}`
      if (comments[at] !== undefined && out.length > 0 && !/^$|^\[/.test(out[out.length - 1]!)) out.push("")
      comment(at)
      out.push(`${key(k)} = ${value(v)}`)
    }
    for (const [k, v] of tables) walk(v, [...path, k])
  }
  walk(doc, [])
  while (out.length > 0 && out[out.length - 1] === "") out.pop()
  return out.join("\n") + "\n"
}

/** One statement of a TOML document: a key and its value, a table header, or a comment or blank line. */
interface Item {
  readonly kind: "trivia" | "key" | "header"
  /** The first part of the key or table name. */
  readonly top: string
  readonly lines: Array<string>
}

const firstKey = (s: string): string => {
  const m = /^\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))/.exec(s)
  return m === null ? "" : (m[1] ?? m[2] ?? m[3] ?? "")
}

/**
 * A document's statements, each with its lines. Values that span lines (multi-line strings,
 * arrays) stay with their key. Undefined when the text is past what this simple reader follows.
 */
const statements = (text: string): Array<Item> | undefined => {
  const items: Array<Item> = []
  let open: "'''" | '"""' | undefined
  let depth = 0
  for (const line of text.replace(/\n$/, "").split("\n")) {
    if (open === undefined && depth === 0) {
      const head = /^\s*\[\[?(.*)$/.exec(line)
      if (head !== null) {
        items.push({ kind: "header", top: firstKey(head[1]!), lines: [line] })
        continue
      }
      if (/^\s*(#.*)?$/.test(line)) {
        items.push({ kind: "trivia", top: "", lines: [line] })
        continue
      }
      items.push({ kind: "key", top: firstKey(line), lines: [line] })
    } else {
      const last = items[items.length - 1]
      if (last === undefined || last.kind !== "key") return undefined
      last.lines.push(line)
    }
    // Follow strings and brackets to the end of the line.
    for (let i = 0; i < line.length; i++) {
      if (open !== undefined) {
        if (open === '"""' && line[i] === "\\") i++
        else if (line.startsWith(open, i)) {
          while (line[i + 3] === open[0]) i++
          i += 2
          open = undefined
        }
        continue
      }
      const c = line[i]
      if (c === "#") break
      if (line.startsWith("'''", i) || line.startsWith('"""', i)) {
        open = line[i] === "'" ? "'''" : '"""'
        i += 2
      } else if (c === '"') {
        for (i++; i < line.length && line[i] !== '"'; i++) if (line[i] === "\\") i++
      } else if (c === "'") {
        for (i++; i < line.length && line[i] !== "'"; i++);
      } else if (c === "[" || c === "{") depth++
      else if (c === "]" || c === "}") depth--
    }
    if (depth < 0) return undefined
  }
  return open === undefined && depth === 0 ? items : undefined
}

/** Plain data with object keys sorted, to compare two documents. */
const canonical = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canonical)
    : isTable(v)
    ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined && v[k] !== null).map((k) => [k, canonical(v[k])]))
    : v

/**
 * The document `text` with its top-level keys named in `owned` replaced by `values`'s, everything
 * else kept as written, comments included: the owned plain keys where the first of them was, the
 * owned tables before the first kept one. Undefined when the result would not read back as the old
 * document with those keys replaced; then write the whole document instead.
 */
export const replaceTopLevel = (
  text: string,
  owned: ReadonlyArray<string>,
  values: Plain,
): string | undefined => {
  const old = parseToml(text)
  const items = statements(text)
  if (Result.isFailure(old) || items === undefined) return undefined
  const mine = (top: string) => owned.includes(top)
  // A comment block right above a statement belongs to it; blank lines and directives such as
  // `#:schema` stand alone.
  type Group = { readonly item: Item; readonly above: ReadonlyArray<Item> }
  const groups: Array<Group> = []
  let block: Array<Item> = []
  for (const item of items) {
    if (item.kind === "trivia" && !/^\s*(#:.*)?$/.test(item.lines[0]!)) block.push(item)
    else if (item.kind === "trivia") {
      for (const t of block) groups.push({ item: t, above: [] })
      block = []
      groups.push({ item, above: [] })
    } else {
      groups.push({ item, above: block })
      block = []
    }
  }
  for (const t of block) groups.push({ item: t, above: [] })
  const firstHeader = groups.findIndex((g) => g.item.kind === "header")
  const root = firstHeader < 0 ? groups : groups.slice(0, firstHeader)
  const rest = firstHeader < 0 ? [] : groups.slice(firstHeader)
  const plain = Object.fromEntries(Object.entries(values).filter(([, v]) => !isTable(v)))
  const tables = Object.fromEntries(Object.entries(values).filter(([, v]) => isTable(v)))
  const plainText = Object.keys(plain).length === 0 ? [] : encodeToml(plain).trimEnd().split("\n")
  const tableText = Object.keys(tables).length === 0 ? [] : encodeToml(tables).trimEnd().split("\n")
  const out: Array<string> = []
  const blank = () => {
    if (out.length > 0 && out[out.length - 1] !== "") out.push("")
  }
  const emit = (g: Group) => {
    if (g.item.kind === "trivia" && g.item.lines[0]!.trim() === "") {
      blank()
      return
    }
    for (const t of g.above) out.push(...t.lines)
    out.push(...g.item.lines)
  }
  // The root: the new plain keys where the first owned one was, else after the leading comments.
  const firstOwned = root.findIndex((g) => g.item.kind === "key" && mine(g.item.top))
  const at = firstOwned >= 0 ? firstOwned : (() => {
    const k = root.findIndex((g) => g.item.kind === "key")
    return k >= 0 ? k : root.length
  })()
  root.forEach((g, i) => {
    if (i === at) {
      if (firstOwned < 0) blank()
      out.push(...plainText)
      if (firstOwned < 0 && plainText.length > 0) blank()
    }
    if (g.item.kind === "key" && mine(g.item.top)) return
    emit(g)
  })
  if (at === root.length) {
    blank()
    out.push(...plainText)
  }
  // The tables: the new ones first, then every section the owned keys do not name.
  if (tableText.length > 0) {
    blank()
    out.push(...tableText)
  }
  let dropping = false
  for (const g of rest) {
    if (g.item.kind === "header") {
      dropping = mine(g.item.top)
      if (!dropping) blank()
    }
    if (!dropping) emit(g)
  }
  while (out[0] === "") out.shift()
  const result = out.join("\n").trimEnd() + "\n"
  const expected = { ...Object.fromEntries(Object.entries(old.success).filter(([k]) => !mine(k))), ...values }
  const back = parseToml(result)
  return Result.isSuccess(back) && Bun.deepEquals(canonical(back.success), canonical(expected)) ? result : undefined
}
