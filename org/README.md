# The organization

How the agents on the board are organized, as files the programs read at launch. Change one in a
pull request and every new run follows it. Rules from the owner arrive as posts the classifier
labels `intent=rule`; the orchestrator writes each into the right file below and lands it as a PR.

```
org/
  org.md                          rules for every project and every agent
  defaults.yaml                   settings every role gets
  roles/<role>.md                 one file per role: frontmatter (settings) + instructions
  projects/<p>/rules.md           rules for one project only (added after org.md)
  projects/<p>/roles/<role>.md    a role's settings and extra instructions in one project
  skills/<name>/SKILL.md          skills that travel with the repo (else ~/.claude/skills/<name>)
```

## Settings, and where each comes from

A setting comes from the first level that sets it: the project's role file, then the role file,
then `defaults.yaml`, then built-in defaults in code (`builtin` in `packages/agent/src/org.ts`:
claude, `claude-opus-5-5`, nothing extra), so a launch never lacks one. `metadata` merges key by
key instead.

| Field | What it does |
|---|---|
| `role`, `answers_to` | Role files only: who the role is and who it asks. |
| `agent`, `model`, `models_by_type` | Which coding agent and model run it; `models_by_type` picks another model by task `type`. |
| `skills` | The only skills a claude agent can load, through a plugin folder made per launch. A skill this machine lacks is left out and logged. |
| `context` | Repo files added to the prompt after the instructions. |
| `metadata` | Your key/values: `{{meta.<key>}}` in instructions, `AGENT_META_<KEY>` in the agent's env, and labels on every post, reply and task it creates. Message labels (`msg`, `role`, …) are refused. |
| `tools_denied`, `effort` | Tools a claude agent may not use, and how hard it thinks. |

Instructions may use `{{owner}}`, `{{repo}}`, `{{project}}` (leads), `{{profile}}` (workers) and
`{{meta.<key>}}`. An unknown placeholder or a bad field stops the launch, naming the file.

## Keeping your own setup out

Agents launch with only their role's skills and no MCP servers. Your own CLAUDE.md still reaches
them unless the machine sets `AGENT_CLAUDE_CONFIG_DIR` to a Claude config folder for agents, logged
in once: `CLAUDE_CONFIG_DIR=<dir> claude /login`.

The message kinds the instructions name (`msg=owner|goal|ask|report|task`) are defined in
`packages/messages`. Decisions behind these rules: `docs/artifacts/fleet-v2-decisions.md`.
