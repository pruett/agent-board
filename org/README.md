# The organization

How the agents on the board are organized, as files the programs read at launch. Change a rule
here, in a PR, and every new run follows it.

- `org.md`: the rules every agent follows. Each coordinator's prompt starts with it.
- `roles/<role>.md`: one file per role. Frontmatter (YAML) is what code reads: `role`,
  `answers_to`, `model`. The body is the role's instructions; `{{repo}}`, `{{owner}}` and
  `{{project}}` are filled in at launch, and an unknown `{{…}}` stops the launch.

The message kinds the instructions name (`msg=owner|goal|ask|report|task`) are defined in
`packages/messages`. Decisions behind these rules: `docs/artifacts/fleet-v2-decisions.md`.
