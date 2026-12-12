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
root, one label per project (`ab.approved.<project>` = the version, since one request can be
triaged into several projects, and two projects approved at once must not overwrite each other). Its build tasks carry `ab.request`, and so do the verify and review
tasks after them; rows are told apart by (`ab.request`, `ab.row`), so a row id can't contain `/`. When a request's rows
are all reviewed, the board starts that request's own closing review (`ab:review:<project>:<request>`,
labelled `ab.request`), which merges that request's PRs and closes the request, not the project; the
project's PRD rows keep the one project review (`ab:review:<project>`). An approval ask about a request's
PRD carries `ab.request` too (set when the project holds `prd:<thread root>`), so approving one PRD
answers only the asks about it. The CLI and gateway name it with
`--request <id>` / `request`. Without a request, everything is as before: the project's PRD under
`prd`, approved on the project's note.

## Rejected

One project per request. Each project brings its own lead, sessions, settings and channels, so a
small request would multiply all of them, and related requests would lose the project's shared
settings and notes.

## Consequences

- Two requests in one project are planned and approved independently.
- A PRD write is told only to the running tasks working from it: `ab.request` the request's, or none for the project's PRD.
- Phase prompts read the PRD of the task's request when it carries `ab.request`, else the project's.
