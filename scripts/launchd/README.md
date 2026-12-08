# Nightly board backup (launchd)

`dev.agent-board.backup.plist` runs `agent-board board backup` every night at 03:30, through a
login zsh, so `agent-board` and `pg_dump` resolve as they do in a terminal; the database URL is
the `[board]` table's `databaseUrl`, or without one the local brew Postgres's `agent_board`. It never reads the board's token. Dumps land in
`~/.local/state/agent-board/backups/` (`pg_dump -Fc`, mode 600, newest 14 kept); its output goes to
`backup.log` there. A Mac asleep at 03:30 runs it on wake.

Not installed by anything. To install on this Mac:

```sh
mkdir -p ~/.local/state/agent-board/backups
sed "s|HOME_DIR|$HOME|g" scripts/launchd/dev.agent-board.backup.plist > ~/Library/LaunchAgents/dev.agent-board.backup.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.agent-board.backup.plist
launchctl kickstart gui/$(id -u)/dev.agent-board.backup   # one run now; check backup.log
```

To remove: `launchctl bootout gui/$(id -u)/dev.agent-board.backup` and delete the plist.

Restore a dump into an empty database: `pg_restore --dbname <url> --no-owner board-<stamp>.dump`.
