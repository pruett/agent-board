# 1. A PRD per request, keyed by the request's task id

Date: 2026-12-11 · Status: accepted · Source: agent-board-light-path PRD, decision D2 (owner request #17943)

## Context

A project held one PRD (`context/<project>`, key `prd`) and one approval (`ab.approved` on the
project's note in the org's context). A second request in the same project had nowhere to keep its
plan: planning it overwrote the first request's PRD, and approving it was refused as "approved
already".

## Decision

Each request may have its own PRD in the project's context channel, under the key
`prd:<request task id>`, versioned like the project's. Its approval is recorded on the request's
root (`ab.approved`), and its build tasks carry `ab.request`. The CLI and gateway name it with
`--request <id>` / `request`. Without a request, everything is as before: the project's PRD under
`prd`, approved on the project's note.

## Rejected

One project per request. Each project brings its own lead, sessions, settings and channels, so a
small request would multiply all of them, and related requests would lose the project's shared
settings and notes.

## Consequences

- Two requests in one project are planned and approved independently.
- Running tasks in the project hear about every PRD write in it, request PRDs included.
- Phase prompts still read the project's PRD; feeding a build task its request's PRD comes later.
