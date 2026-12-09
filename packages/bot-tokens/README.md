# @agent-board/bot-tokens

Per-bot tokens for the gateway (#12027). Each token stands for one bot with a fixed role, project
(none for the orchestrator) and machine name, chosen by the owner when it is issued. The gateway
turns a bearer token into a `Caller` from that record alone, so a bot never claims its own role.

```sh
agent-board token new --role implementer --project agent-board --machine devin-1 [--label …] [--op op://vault/item/field]
agent-board token list
agent-board token rotate bt_0a1b2c3d4e5f [--op op://vault/item/field]
agent-board token revoke bt_0a1b2c3d4e5f
```

- A token is `abt_` and 43 base64url characters. Only its sha256 is stored. The plaintext is
  printed once, or, with `--op`, written to 1Password (on `op`'s stdin, never argv) and not printed.
- Owner only: the commands refuse inside another role's session, and need this machine's `[board]`
  table, since the records live in the board's database.
- `resolve(bearer)` gives `{ tokenId, label, caller }`, or `BotTokenRefused` (`unknown` or
  `revoked`). The caller's task is none; the gateway sets it per call.

## Storage

One table, `agent_board_bot_tokens`, in the board's Postgres (`[board] databaseUrl`), beside
Board's own `board_*` and `a2_*` tables, made on first use. Not a board channel: every agent token
can read and post on the board, so a record there could be read or forged by an agent; the table
is reachable only with the database URL. `BotTokenStore.layerMemory` is the same store in memory,
for tests.

The owner and agent tokens of `@board/auth-token` are separate and keep working unchanged.
