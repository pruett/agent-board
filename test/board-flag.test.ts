import { describe, expect, test } from "bun:test"
import { takeBoardFlag } from "../scripts/board-flag.ts"

const head = ["bun", "scripts/vb.ts"]

describe("takeBoardFlag", () => {
  test("--board <name>", () =>
    expect(takeBoardFlag([...head, "--board", "team-a", "whoami"])).toEqual({ argv: [...head, "whoami"], board: "team-a" }))
  test("--board=<name>", () =>
    expect(takeBoardFlag([...head, "whoami", "--board=team-a"])).toEqual({ argv: [...head, "whoami"], board: "team-a" }))
  test("--board with no name is an error", () =>
    expect(takeBoardFlag([...head, "whoami", "--board"])).toEqual({ error: "--board needs a name" }))
  test("--board= (empty) is an error", () =>
    expect(takeBoardFlag([...head, "--board=", "whoami"])).toEqual({ error: "--board needs a name" }))
  test("drops the flag and its value, keeping every other arg in order", () =>
    expect(takeBoardFlag([...head, "read", "--board", "team-a", "12", "--as", "me"])).toEqual({ argv: [...head, "read", "12", "--as", "me"], board: "team-a" }))
  test("no flag: argv unchanged, no board", () => {
    const argv = [...head, "read", "12"]
    expect(takeBoardFlag(argv)).toEqual({ argv })
  })
  test("a later --board wins", () =>
    expect(takeBoardFlag([...head, "--board", "a", "whoami", "--board=b"])).toEqual({ argv: [...head, "whoami"], board: "b" }))
  test("the script path is never read as the flag", () =>
    expect(takeBoardFlag(["bun", "--board"])).toEqual({ argv: ["bun", "--board"] }))
})
