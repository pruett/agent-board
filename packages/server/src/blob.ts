/** Atomic folder-backed BlobStore for self-hosted Vercel Board attachments. */
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import type { BlobStore } from "@vercel/board/backend-postgres"

export class BadBlobKey extends Error {
  constructor(readonly key: string) {
    super(`blob-fs: refused key ${JSON.stringify(key)}`)
  }
}

const checked = (key: string): string => {
  const segments = key.split("/")
  if (key.includes("\\") || key.includes("\0") || segments.some((s) => s === "" || s.startsWith("."))) {
    throw new BadBlobKey(key)
  }
  return key
}

const missing = (e: unknown): boolean => (e as { code?: string } | null)?.code === "ENOENT"
let writes = 0

const writeAtomic = async (path: string, data: Uint8Array | string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${++writes}.tmp`
  await writeFile(tmp, data, { mode: 0o600 })
  await rename(tmp, path)
}

export const fsBlob = (dir: string): BlobStore & Required<Pick<BlobStore, "head">> => {
  const root = resolve(dir)
  const dataPath = (key: string) => join(root, checked(key))
  const typePath = (key: string) => join(root, ".types", checked(key))
  return {
    async put(key, data, contentType) {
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
      } catch (e) {
        if (missing(e)) return null
        throw e
      }
    },
    async head(key) {
      try {
        const info = await stat(dataPath(key))
        return info.isFile() ? { size: info.size } : null
      } catch (e) {
        if (missing(e)) return null
        throw e
      }
    },
  }
}
