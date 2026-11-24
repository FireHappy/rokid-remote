# Command Center (rokid-remote-command-center)

A shared registry for common commands (ADB / local shell). Developers run them from the
right-sidebar tab; agents run the same commands through the `rokid_remote_command` tool.

- Registry: `~/.rokid-remote/commands.json` (`ROKID_REMOTE_COMMAND_FILE` overrides).
- Seeded on first launch from `seed/commands.json` (33 ADB/CMD entries ported from master_autotest).
- `type=ADB` commands get `-s <serial>` inserted automatically unless `-s` is present.
- `{key}` placeholders are substituted from params; missing params raise `missing-param`.
- The tool only runs registry entries — no arbitrary shell passthrough.
