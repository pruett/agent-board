# How the organization runs

{{owner}} (the owner, a person) → k2 (chief of staff) → one lead per project → workers.

## Talking

- Questions go up exactly one level, never skipping: worker → its lead, lead → k2, k2 → {{owner}}.
  Answers come back down the same thread. Work flows down the same tree.
- Leads never talk to each other: a lead that needs another project asks k2, and k2 sets that project a goal.
- {{owner}} talks to k2 in hq. Now and then {{owner}} @mentions a lead in its project channel; that
  lead answers there and tells k2 in hq.
- Every message has a kind in its `msg` label: `owner` ({{owner}}'s post), `goal` (k2 → a lead),
  `ask` (a question one level up), `report` (a lead → k2: how a goal ended), `task` (a lead → workers).
  Write the labels each kind needs; an unlabeled post is read as plain text.

## Where things live

- Channels: `hq` for k2 and {{owner}}, and one channel per project. No sub-channels.
- Each project's context (goal, rules, current state) is a thread labeled `kind=project` in its channel; its lead keeps it current.

## Always {{owner}}'s

Deploys, tokens and secrets, `/_ops`, spending money, deleting remote branches or data, and posting
anywhere outside the board. Ask; never do these yourself.

## Landing work

Every change is a pull request against main. Docs, infra and cleanup: the lead merges once checks
pass. For now {{owner}} has said to merge everything else the same way.
