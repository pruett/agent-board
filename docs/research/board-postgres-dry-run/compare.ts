/**
 * Dry-run check (#8409): every message in the snapshot's own projection (board_messages.data, what
 * the 0.57.0 board served) against what the 0.68.0 Postgres board answers over HTTP.
 * bun --no-env-file compare.ts <board.sqlite> [baseUrl] [ids...]
 * Run from a scratch project with @vercel/board@0.68.0 installed, not from this repo (it pins 0.57.0).
 */
import { Database } from "bun:sqlite"

const [file, base = "http://localhost:8799/api/board", ...picked] = process.argv.slice(2)
const lite = new Database(file!, { readonly: true })
type Msg = Record<string, any>
const old = new Map<string, Msg>()
for (const row of lite.query("select data from board_messages order by id").all() as { data: string }[]) {
  const m = JSON.parse(row.data)
  old.set(String(m.id), m)
}

const get = async (path: string) => {
  const r = await fetch(base + path)
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`)
  return r.json() as Promise<any>
}

// Every thread, root + all replies, from the new board.
const fresh = new Map<string, Msg>()
const roots = [...old.values()].filter((m) => m.re === null || m.re === undefined)
for (const root of roots) {
  const first = await get(`/messages/${root.id}?limit=500`)
  fresh.set(String(first.message.id), first.message)
  for (const r of first.replies) fresh.set(String(r.id), r)
  if (first.replies.length >= 500) console.warn(`thread ${root.id}: more than 500 replies, not paged`)
}

const FIELDS = ["channel", "text", "re", "deleted", "createdAt", "editedAt", "noSync"] as const
/** Canonical form: undefined → null, numbers → strings, object keys sorted (0.57.0 and 0.68.0 differ in both). */
const norm = (v: any): any => v === undefined ? null : typeof v === "number" ? String(v) : Array.isArray(v) ? v.map(norm) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])])) : v
const diffs: string[] = []
const fieldDiff = new Map<string, number>()
const note = (id: string, f: string, a: unknown, b: unknown) => {
  fieldDiff.set(f, (fieldDiff.get(f) ?? 0) + 1)
  if (diffs.length < 40) diffs.push(`#${id} ${f}: old=${JSON.stringify(a)?.slice(0, 160)} new=${JSON.stringify(b)?.slice(0, 160)}`)
}
for (const [id, o] of old) {
  const n = fresh.get(id)
  if (!n) { note(id, "missing", o.channel, null); continue }
  for (const f of FIELDS) if (JSON.stringify(norm(o[f])) !== JSON.stringify(norm(n[f]))) note(id, f, o[f], n[f])
  for (const f of ["by", "labels", "reactions"] as const) if (JSON.stringify(norm(o[f])) !== JSON.stringify(norm(n[f]))) note(id, f, o[f], n[f])
  if (o.task || n.task) {
    const ot = o.task ?? {}, nt = n.task ?? {}
    for (const f of ["state", "owner", "by", "for", "needs", "epoch", "claim", "blocked", "result", "reason"]) {
      if (JSON.stringify(norm(ot[f])) !== JSON.stringify(norm(nt[f]))) note(id, `task.${f}`, ot[f], nt[f])
    }
  }
}

// Counts per channel.
const channels = (await get("/channels?limit=500")).channels as { path: string; messages?: number; threads?: number }[]
const oldCount = new Map<string, number>()
for (const m of old.values()) oldCount.set(m.channel, (oldCount.get(m.channel) ?? 0) + 1)
const countDiff = channels.filter((c) => c.messages !== undefined && c.messages !== oldCount.get(c.path)).map((c) => `${c.path}: old=${oldCount.get(c.path)} new=${c.messages}`)

// Open tasks and their claims.
const open = [...old.values()].filter((m) => m.task && ["claimed", "ready", "waiting", "blocked"].includes(m.task.state))
const openRows = open.map((m) => {
  const n = fresh.get(String(m.id))?.task
  return `#${m.id} ${m.task.state}/${n?.state} claim old=${m.task.claim?.actor ?? "-"}@${m.task.claim?.until ?? "-"} new=${n?.claim?.actor ?? "-"}@${n?.claim?.until ?? "-"}`
})

const spot = (picked.length ? picked : ["94", "1139", "8409", "8449", "8628"]).map((id) => {
  const o = old.get(id), n = fresh.get(id)
  return `#${id} ${o ? "old✓" : "old✗"} ${n ? "new✓" : "new✗"} ${n?.channel ?? ""} by=${n?.by?.actor ?? ""} "${String(n?.text ?? "").slice(0, 50).replace(/\n/g, " ")}"`
})

console.log(JSON.stringify({
  oldMessages: old.size, newMessages: fresh.size, threads: roots.length,
  fieldDiffs: Object.fromEntries(fieldDiff), sampleDiffs: diffs,
  channels: channels.length, countDiffs: countDiff,
  openTasks: openRows, spot,
}, null, 2))
