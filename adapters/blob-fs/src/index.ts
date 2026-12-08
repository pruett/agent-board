/**
 * Board's `BlobStore` in a folder: each key's bytes at `<dir>/<key>`, its content type at
 * `<dir>/.types/<key>`. Keys are Board's own (`board/attachments/<id>`, `….json`); a key with an
 * empty, `.` or `..` segment, a segment starting with `.`, a backslash or a NUL is refused, so no key
 * reaches outside the folder or into `.types`. Writes go to a temp file and are renamed into place,
 * so a reader sees a whole file or none. No `uploadUrl`: Board keeps uploads at 4 MB.
 */
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import type { BlobStore } from "@vercel/board/backend-postgres"

/** A key this store refuses; the message names the key, which is Board's, never a secret. */
export class BadBlobKey extends Error {
  constructor(readonly key: string) {
    super(`blob-fs: refused key ${JSON.stringify(key)}`)
  }
}

const TYPES = ".types"

const checked = (key: string): string => {
  const segments = key.split("/")
  const bad = key.includes("\\") || key.includes("\0") ||
    segments.some((s) => s === "" || s.startsWith("."))
  if (bad) throw new BadBlobKey(key)
  return key
}

const missing = (error: unknown): boolean => (error as { code?: string } | null)?.code === "ENOENT"

let writes = 0

/** Write `data` to `path` through a temp file beside it, mode 600. */
const writeAtomic = async (path: string, data: Uint8Array | string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${++writes}.tmp`
  await writeFile(tmp, data, { mode: 0o600 })
  await rename(tmp, path)
}

/** A `BlobStore` on the folder `dir` (made on the first write). */
export const fsBlob = (dir: string): BlobStore & Required<Pick<BlobStore, "head">> => {
  const root = resolve(dir)
  const dataPath = (key: string) => join(root, checked(key))
  const typePath = (key: string) => join(root, TYPES, checked(key))
  return {
    async put(key, data, contentType) {
      // The type first: a reader that finds the bytes also finds their type.
      await writeAtomic(typePath(key), contentType)
      await writeAtomic(dataPath(key), data)
    },
    async get(key) {
      try {
        const [data, contentType] = await Promise.all([
          readFile(dataPath(key)),
          readFile(typePath(key), "utf8").catch((e: unknown) => (missing(e) ? "application/octet-stream" : Promise.reject(e))),
        ])
        return { data: new Uint8Array(data), contentType }
      } catch (error) {
        if (missing(error)) return null
        throw error
      }
    },
    async head(key) {
      try {
        const info = await stat(dataPath(key))
        return info.isFile() ? { size: info.size } : null
      } catch (error) {
        if (missing(error)) return null
        throw error
      }
    },
  }
}
