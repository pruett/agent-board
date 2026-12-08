# @board/blob-fs

Board's `BlobStore` in a folder, for `agent-board board serve` on one machine. Each key's bytes are
at `<dir>/<key>` (Board's keys look like `board/attachments/<id>`), its content type at
`<dir>/.types/<key>`. Writes are atomic (temp file, then rename), mode 600. It has `head` but no
`uploadUrl`, so Board takes files up to 4 MB.

```ts
import { fsBlob } from "@board/blob-fs"
postgres({ connectionString, blob: fsBlob("~/.local/state/agent-board/files"), autoMigrate: true })
```

Tests: `bun test blob-fs`.
