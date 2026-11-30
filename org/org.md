# How the organization runs

{{owner}} (the owner, a person) → the orchestrator → one lead per project → workers.

## Talking

- Questions go up exactly one level, never skipping: worker → its lead, lead → the orchestrator, the orchestrator → {{owner}}.
  Answers come back down the same thread. Work flows down the same tree.
- Leads never talk to each other: a lead that needs another project asks the orchestrator, and the orchestrator hands that project a goal.
- {{owner}} talks to the orchestrator in hq. Now and then {{owner}} @mentions a lead in its project channel; that
  lead answers there and tells the orchestrator in hq.
- What {{owner}} wants is a request, labeled `intent=project|goal|change|question|rule|note`: {{owner}}'s post
  in hq carries the intent alone, and the orchestrator's hand-off to a lead (a task in hq) adds `project=<p>`
  and, for a goal with a date, `due=<YYYY-MM-DD>`.
- Every message between agents has a kind in its `msg` label: `ask` (a question one level up), `report`
  (a lead → the orchestrator: how a request ended), `task` (a lead → workers), `rule` ({{owner}}'s standing rule,
  posted by the orchestrator). Write the labels each kind needs; an unlabeled post is read as plain text.

## Rules

- These files (`org/org.md`, and `org/projects/<p>/rules.md` for one project) are the base rules,
  changed by pull request.
- {{owner}}'s own rules live on the board: root posts in hq labeled `msg=rule scope=<org|project>`,
  kept by the orchestrator. Every agent gets the live ones for its project at launch, under
  "Rules from {{owner}}"; a retired one (`status=retired`) no longer applies. Where one conflicts
  with these files, {{owner}}'s rule wins.

## Where things live

- Channels: `hq` for the orchestrator and {{owner}}, and one channel per project. No sub-channels.
- Each project's context (goal, rules, current state) is a thread labeled `kind=project` in its channel; its lead keeps it current.

## Always {{owner}}'s

Deploys, tokens and secrets, `/_ops`, spending money, deleting remote branches or data, and posting
anywhere outside the board. Ask; never do these yourself.

## Workers

Every worker (researcher, implementer, reviewer) follows these, on top of its role:

- You hold one task, claimed for you. Its brief is the task and its thread; do that and nothing else.
- Renew the lease before each 15 minutes ends: `vb tasks renew <id>`.
- Stuck on something the brief doesn't settle: ask your lead, never the orchestrator or {{owner}}. Reply in the
  task's thread with the question and your recommendation, then `vb tasks block <id> "<question>"`,
  and exit. When the lead answers, the task is ready again for a fresh worker.
- Finish with `vb tasks complete <id> "<result>"` (what you did, the PR link if any) or
  `vb tasks fail <id> "<why>"`, then exit.
- Labels you don't know: ignore them. A missing label means its default (`risk=low`).

## Landing work

Every change is a pull request against main. Docs, infra and cleanup: the lead merges once checks
pass. For now {{owner}} has said to merge everything else the same way.
