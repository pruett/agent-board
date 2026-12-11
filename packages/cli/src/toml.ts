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

/**
 * The keys `template` has that `doc` lacks, as a document of only those: a table both have is
 * compared key by key; a key `doc` has is its own, whatever its value (even a value where the
 * template has a table).
 */
export const missingFrom = (doc: Plain, template: Plain): Plain => {
  const out: Plain = {}
  for (const [k, v] of Object.entries(template)) {
    if (!(k in doc)) out[k] = v
    else if (isTable(v) && isTable(doc[k])) {
      const sub = missingFrom(doc[k] as Plain, v)
      if (Object.keys(sub).length > 0) out[k] = sub
    }
  }
  return out
}

/** `doc` with what it lacks of `extra` added; nothing `doc` has changes. */
export const fillMissing = (doc: Plain, extra: Plain): Plain => {
  const out: Plain = { ...doc }
  for (const [k, v] of Object.entries(missingFrom(doc, extra))) {
    out[k] = isTable(v) && isTable(doc[k]) ? fillMissing(doc[k] as Plain, v) : v
  }
  return out
}

/** The dotted path of each key `missingFrom` would add: the first key along each path that `doc` lacks. */
export const missingPaths = (doc: Plain, template: Plain, prefix: ReadonlyArray<string> = []): Array<string> =>
  Object.entries(missingFrom(doc, template)).flatMap(([k, v]) =>
    k in doc && isTable(v)
      ? missingPaths(doc[k] as Plain, template[k] as Plain, [...prefix, k])
      : [[...prefix, k].map(key).join(".")]
  )

/** A dotted key at the start of `s` (before `=` or `]`), as its parts; undefined when it is not one. */
const keyPath = (s: string): Array<string> | undefined => {
  const parts: Array<string> = []
  let i = 0
  const space = () => {
    while (s[i] === " " || s[i] === "\t") i++
  }
  for (;;) {
    space()
    const m = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))/.exec(s.slice(i))
    if (m === null) return undefined
    parts.push(m[1] !== undefined ? (JSON.parse(`"${m[1]}"`) as string) : (m[2] ?? m[3])!)
    i += m[0].length
    space()
    if (s[i] !== ".") return parts
    i++
  }
}

/** A table header's path; undefined for an array-of-tables header or one this reader does not follow. */
const headerPath = (line: string): Array<string> | undefined => {
  const m = /^\s*\[(?!\[)(.*)$/.exec(line)
  return m === null ? undefined : keyPath(m[1]!)
}

const samePath = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => a.length === b.length && a.every((x, i) => x === b[i])

const valueAt = (doc: unknown, path: ReadonlyArray<string>): unknown =>
  path.reduce<unknown>((v, k) => (isTable(v) ? v[k] : undefined), doc)

/** Whether `doc` lacks `path` with nothing in the way: no value of its own at any table along it. */
const lacks = (doc: Plain, path: ReadonlyArray<string>): boolean => {
  let v: unknown = doc
  for (const k of path) {
    if (!isTable(v)) return false
    if (!(k in v)) return true
    v = v[k]
  }
  return false
}

/** A statement with the comment lines right above it. */
interface Entry {
  readonly above: ReadonlyArray<string>
  readonly item: Item
}

/** A section of a document: the root, or one `[header]` with the comment lines above it, and its keys. */
interface Section {
  readonly path: ReadonlyArray<string>
  readonly above: ReadonlyArray<string>
  readonly header: ReadonlyArray<string>
  readonly entries: Array<Entry>
}

const sectionsOf = (items: ReadonlyArray<Item>): Array<Section> | undefined => {
  const out: Array<Section> = [{ path: [], above: [], header: [], entries: [] }]
  let block: Array<string> = []
  for (const item of items) {
    if (item.kind === "trivia") {
      // Comment lines right above a statement belong to it; a blank line or a `#:` directive ends them.
      if (/^\s*(#:.*)?$/.test(item.lines[0]!)) block = []
      else block.push(item.lines[0]!)
      continue
    }
    if (item.kind === "header") {
      const path = headerPath(item.lines[0]!)
      if (path === undefined) return undefined
      out.push({ path, above: block, header: item.lines, entries: [] })
    } else out[out.length - 1]!.entries.push({ above: block, item })
    block = []
  }
  return out
}

/** A statement's lines with its key under `prefix`: `a = 1` as `p.q.a = 1`. */
const prefixed = (prefix: ReadonlyArray<string>, lines: ReadonlyArray<string>): Array<string> =>
  prefix.length === 0 ? [...lines] : [`${prefix.map(key).join(".")}.${lines[0]!.trimStart()}`, ...lines.slice(1)]

/**
 * The line where new keys of the section at `path` go: after its last key (after its header when
 * it has none). For the root with no keys, above the first table and the comments right above it.
 * Undefined when `text` has no `[path]` header.
 */
const insertAt = (text: string, path: ReadonlyArray<string>): number | undefined => {
  const items = statements(text)
  if (items === undefined) return undefined
  let line = 0
  let inSection = path.length === 0
  let found = path.length === 0
  let after: number | undefined
  let firstHeader: number | undefined
  let comments: number | undefined
  for (const item of items) {
    if (item.kind === "header") {
      firstHeader ??= comments ?? line
      const p = headerPath(item.lines[0]!)
      inSection = p !== undefined && samePath(p, path)
      if (inSection) {
        found = true
        after = line + 1
      }
    } else if (item.kind === "key" && inSection) after = line + item.lines.length
    if (item.kind === "trivia" && /^\s*#(?!:)/.test(item.lines[0]!)) comments ??= line
    else comments = undefined
    line += item.lines.length
  }
  if (!found) return undefined
  return after ?? firstHeader ?? line
}

/** `text` with `add` put in at line `index`, a blank line around a commented block. */
const splice = (text: string, index: number, add: ReadonlyArray<string>): string => {
  const lines = text.replace(/\n$/, "").split("\n")
  const before = lines.slice(0, index)
  const rest = lines.slice(index)
  const commented = add.length > 0 && /^\s*#/.test(add[0]!)
  const gap = commented && before.length > 0 && before[before.length - 1] !== "" ? [""] : []
  const tail = rest.length > 0 && rest[0] !== "" && /^\s*[#[]/.test(rest[0]!) ? [""] : []
  return [...before, ...gap, ...add, ...tail, ...rest].join("\n") + "\n"
}

/** `text` with `add` at its end, after a blank line. */
const append = (text: string, add: ReadonlyArray<string>): string => text.replace(/\n*$/, "") + "\n\n" + add.join("\n") + "\n"

const reads = (text: string): boolean => Result.isSuccess(parseToml(text))

/** What `addMissing` did: the new text, what it added, and what it could not place. */
export interface Added {
  readonly text: string
  /** Each table added whole (`[phases.review]`) and each key added to a table (`prompt.idle`). */
  readonly added: ReadonlyArray<string>
  /** What is still missing because it could not be placed (inside an inline table, say), to add by hand. */
  readonly left: ReadonlyArray<string>
}

/**
 * `text` with every key `templateText` has and it lacks added as the template writes it, comments
 * above it included, and nothing it has changed: its own comments, layout and values stay. A table
 * it lacks whole goes at the end; a key of a table it has goes after that table's last key.
 * Undefined when either text is past what this reader follows, or when the result would not read
 * back as `text`'s values with only keys added.
 */
export const addMissing = (text: string, templateText: string): Added | undefined => {
  const doc = parseToml(text)
  const template = parseToml(templateText)
  const templateItems = statements(templateText)
  if (Result.isFailure(doc) || Result.isFailure(template) || templateItems === undefined || statements(text) === undefined) {
    return undefined
  }
  const sections = sectionsOf(templateItems)
  if (sections === undefined) return undefined
  let out = text
  const added: Array<string> = []
  const current = () => Result.getOrThrow(parseToml(out))
  for (const section of sections) {
    if (section.path.length > 0 && lacks(current(), section.path)) {
      // The whole table, as the template writes it, at the end.
      const next = append(out, [...section.above, ...section.header, ...section.entries.flatMap((e) => [...e.above, ...e.item.lines])])
      if (reads(next)) {
        out = next
        added.push(`[${section.path.map(key).join(".")}]`)
      }
      continue
    }
    if (!isTable(valueAt(current(), section.path))) continue
    for (const entry of section.entries) {
      const rel = keyPath(entry.item.lines[0]!)
      if (rel === undefined) continue
      const full = [...section.path, ...rel]
      if (!lacks(current(), full)) continue
      // Into the table's own section; else under a new [table] header at the end (a table only its
      // subtables' headers made); else as dotted keys into the nearest section above it.
      const tries: ReadonlyArray<() => string | undefined> = [
        () => {
          const i = insertAt(out, section.path)
          return i === undefined ? undefined : splice(out, i, [...entry.above, ...entry.item.lines])
        },
        () => (section.path.length === 0 ? undefined : append(out, [`[${section.path.map(key).join(".")}]`, ...entry.above, ...entry.item.lines])),
        () => {
          for (let n = section.path.length - 1; n >= 0; n--) {
            const i = insertAt(out, section.path.slice(0, n))
            if (i !== undefined) return splice(out, i, [...entry.above, ...prefixed(section.path.slice(n), entry.item.lines)])
          }
          return undefined
        },
      ]
      for (const attempt of tries) {
        const next = attempt()
        if (next !== undefined && reads(next)) {
          out = next
          added.push(full.map(key).join("."))
          break
        }
      }
    }
  }
  const back = current()
  // Nothing the file had may change: filling the old values with the new ones must give the new ones.
  if (!Bun.deepEquals(canonical(fillMissing(doc.success, back)), canonical(back))) return undefined
  return { text: out, added, left: missingPaths(back, template.success) }
}
