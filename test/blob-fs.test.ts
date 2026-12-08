import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BadBlobKey, fsBlob } from "@board/blob-fs"

const dirs: Array<string> = []
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "blob-fs-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const bytes = (text: string) => new TextEncoder().encode(text)
const text = async (data: ReadableStream<Uint8Array> | Uint8Array) =>
  new TextDecoder().decode(data instanceof Uint8Array ? data : new Uint8Array(await new Response(data).arrayBuffer()))

describe("fsBlob", () => {
  test("put then get returns the bytes and type; head the size", async () => {
    const dir = folder()
    const blob = fsBlob(dir)
    await blob.put("board/attachments/abc", bytes("hello"), "text/plain")
    const got = await blob.get("board/attachments/abc")
    expect(got?.contentType).toBe("text/plain")
    expect(await text(got!.data)).toBe("hello")
    expect(await blob.head("board/attachments/abc")).toEqual({ size: 5 })
    // On disk under the key, private.
    expect(readFileSync(join(dir, "board/attachments/abc"), "utf8")).toBe("hello")
    expect(statSync(join(dir, "board/attachments/abc")).mode & 0o777).toBe(0o600)
  })

  test("a key and its .json sibling are separate files", async () => {
    const blob = fsBlob(folder())
    await blob.put("board/attachments/abc", bytes("data"), "image/png")
    await blob.put("board/attachments/abc.json", bytes("{}"), "application/json")
    expect((await blob.get("board/attachments/abc"))?.contentType).toBe("image/png")
    expect(await text((await blob.get("board/attachments/abc.json"))!.data)).toBe("{}")
  })

  test("put replaces what was there", async () => {
    const blob = fsBlob(folder())
    await blob.put("k", bytes("one"), "text/plain")
    await blob.put("k", bytes("two!"), "application/octet-stream")
    const got = await blob.get("k")
    expect(await text(got!.data)).toBe("two!")
    expect(got?.contentType).toBe("application/octet-stream")
    expect(await blob.head("k")).toEqual({ size: 4 })
  })

  test("nothing under a key is null for get and head", async () => {
    const blob = fsBlob(folder())
    expect(await blob.get("board/attachments/none")).toBeNull()
    expect(await blob.head("board/attachments/none")).toBeNull()
  })

  test("a directory is not a blob", async () => {
    const blob = fsBlob(folder())
    await blob.put("board/attachments/abc", bytes("x"), "text/plain")
    expect(await blob.head("board/attachments")).toBeNull()
  })

  test("refuses keys that leave the folder or reach .types", async () => {
    const blob = fsBlob(folder())
    for (const key of ["../x", "a/../../x", "/etc/passwd", "a//b", "", ".types/k", "a/.hidden", "a\\b", "a\0b"]) {
      await expect(blob.put(key, bytes("x"), "text/plain")).rejects.toBeInstanceOf(BadBlobKey)
      await expect(blob.get(key)).rejects.toBeInstanceOf(BadBlobKey)
      await expect(blob.head(key)).rejects.toBeInstanceOf(BadBlobKey)
    }
  })
})
