/**
 * `agent-board board serve` on a real Postgres, end to end: the CLI from source, on port 8799, with
 * the owner's and an agent's tokens, every setting in config.toml (no BOARD_* variables). It
 * round-trips a task, an attachment and a claim, then restarts the server and reads them back from
 * the database and the files folder.
 *
 * Skipped unless AGENT_BOARD_TEST_PG names a throwaway database. With a password in that URL it
 * also checks the password never prints; set one up with brew Postgres (postgresql@17):
 *   printf 'Sekr3tPW99' > $TMP/pw
 *   initdb -D $TMP/pg -U tester --auth=scram-sha-256 --pwfile=$TMP/pw
 *   pg_ctl -D $TMP/pg -o "-p 55432 -k '' -c listen_addresses=localhost" -l $TMP/pg.log -w start
 *   PGPASSWORD=Sekr3tPW99 createdb -h localhost -p 55432 -U tester board_test
 *   AGENT_BOARD_TEST_PG=postgres://tester:Sekr3tPW99@localhost:55432/board_test bun --no-env-file test board-serve-pg
 * then `pg_ctl -D $TMP/pg stop` and delete $TMP/pg. (Without a password: `initdb --auth=trust`,
 * and a URL like postgres://tester@localhost:55432/board_test; the password check is then skipped.)
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sha256Hex } from "@board/auth-token"

const PG = process.env.AGENT_BOARD_TEST_PG
const PORT = 8799
const URL_ = `http://127.0.0.1:${PORT}/api/board`
const OWNER = "owner-token-".repeat(4)
const AGENT = "agent-token-".repeat(4)
const main = join(import.meta.dir, "..", "packages/cli/src/main.ts")

describe.skipIf(!PG)("board serve on Postgres (AGENT_BOARD_TEST_PG)", () => {
  let dir = ""
  let env: Record<string, string> = {}
  let server: ReturnType<typeof Bun.spawn> | undefined
  let startup = ""

  /** Start `board serve` and wait for its `serving:` line. */
  const start = async () => {
    const child = Bun.spawn([process.execPath, "--no-env-file", main, "board", "serve"], { env, stdout: "pipe", stderr: "pipe" })
    server = child
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader()
    let out = ""
    const deadline = Date.now() + 30_000
    while (!out.includes("serving:")) {
      if (Date.now() > deadline) throw new Error(`board serve did not start:\n${out}`)
      const { value, done } = await reader.read()
      if (done) throw new Error(`board serve exited:\n${out}\n${await new Response(child.stderr as ReadableStream).text()}`)
      out += new TextDecoder().decode(value)
    }
    reader.releaseLock()
    return out
  }
  const stop = async () => {
    server?.kill("SIGTERM")
    await server?.exited
    server = undefined
  }

  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const response = await fetch(URL_ + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: response.status, body: await response.json() as any }
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "board-serve-pg-"))
    mkdirSync(join(dir, "config/agent-board"), { recursive: true })
    writeFileSync(
      join(dir, "config/agent-board/config.toml"),
      [
        `url = "${URL_}"`,
        `token = "${OWNER}"`,
        "",
        "[board]",
        `databaseUrl = "$AGENT_BOARD_TEST_PG"`,
        `port = ${PORT}`,
        `files = "${join(dir, "files")}"`,
        `ownerId = "token:user:owner"`,
        `ownerHandle = "owner"`,
        `tokens = ${JSON.stringify(JSON.stringify({ [await sha256Hex(AGENT)]: { id: "token:agent:implementer", handle: "implementer" } }))}`,
        "",
      ].join("\n"),
    )
    env = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      XDG_CONFIG_HOME: join(dir, "config"),
      XDG_STATE_HOME: join(dir, "state"),
      AGENT_BOARD_TEST_PG: PG!,
    }
    startup = await start()
  }, 60_000)

  afterAll(async () => {
    await stop()
    rmSync(dir, { recursive: true, force: true })
  })

  test("round-trips a task, an attachment and a claim, and keeps them across a restart", async () => {
    // Startup names the backend, schema, files and URL, never a password.
    expect(startup).toContain("backend: postgres (schema ")
    expect(startup).toContain(`files: ${join(dir, "files")}`)
    expect(startup).toContain(`serving: ${URL_}`)
    const password = decodeURIComponent(new URL(PG!).password)
    if (password) {
      expect(startup).toContain(`database: ${PG!.replace(`:${new URL(PG!).password}@`, "@")}`)
      expect(startup).not.toContain(password)
    }
    expect(startup).not.toContain(OWNER)

    // The owner files a task.
    const created = await call(OWNER, "POST", "/tasks", { channel: "work", text: `pg round trip ${Date.now()}` })
    expect(created.status).toBe(201)
    const id: string = created.body.task.id

    // An attachment, posted in the task's thread, lands in the files folder and reads back for the agent.
    const uploaded = await fetch(`${URL_}/attachments`, {
      method: "POST",
      headers: { authorization: `Bearer ${OWNER}`, "content-type": "text/plain", "x-board-filename": "note.txt" },
      body: "hello postgres",
    })
    expect(uploaded.status).toBe(201)
    const attachment: string = ((await uploaded.json()) as any).attachment.id
    expect((await call(OWNER, "POST", "/messages", { re: id, text: "the note", attachments: [attachment] })).status).toBe(201)
    expect(existsSync(join(dir, "files/board/attachments", attachment))).toBe(true)
    const download = async () =>
      (await fetch(`${URL_}/attachments/${attachment}`, { headers: { authorization: `Bearer ${AGENT}` } })).text()
    expect(await download()).toBe("hello postgres")

    // The agent claims it; its proof settles it only for the agent (claim_not_held, our patch).
    const claimed = await call(AGENT, "POST", `/tasks/${id}/claim`, {})
    expect(claimed.status).toBe(200)
    const { epoch, token } = claimed.body.claim
    expect(claimed.body.task.task.claim.actor).toBe("token:agent:implementer")
    const stolen = await call(OWNER, "POST", `/tasks/${id}/complete`, { epoch, token, result: "not mine" })
    expect(stolen.status).toBe(409)
    expect(stolen.body.error.code).toBe("claim_not_held")
    expect((await call(AGENT, "POST", `/tasks/${id}/complete`, { epoch, token, result: "done" })).status).toBe(200)

    // A restart reads it all back from Postgres and the folder.
    await stop()
    await start()
    const read = await call(OWNER, "GET", `/messages/${id}`)
    expect(read.status).toBe(200)
    expect(read.body.message.task).toMatchObject({ state: "completed", result: "done", epoch: 1 })
    expect(await download()).toBe("hello postgres")
  }, 60_000)

  test("board backup dumps the database with pg_dump", async () => {
    const child = Bun.spawn([process.execPath, "--no-env-file", main, "board", "backup", "--keep", "1"], { env, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    expect(err).toBe("")
    expect(code).toBe(0)
    const file = /backup: (\S+\.dump)/.exec(out)?.[1]
    expect(file?.startsWith(join(dir, "state/agent-board/backups/board-"))).toBe(true)
    expect(existsSync(file!)).toBe(true)
  }, 60_000)
})
