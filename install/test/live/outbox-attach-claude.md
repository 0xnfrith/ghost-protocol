# The outbox attach in real Claude Code: the last run

[`outbox-attach-claude.sh`](outbox-attach-claude.sh), run by hand on Linux on 2026-11-27, Claude Code 2.1.322, model `claude-haiku-5-5`, with a setup token in `CLAUDE_CODE_OAUTH_TOKEN`. Two runs, both passed (`0 failed`). Without a login it prints a SKIP line and exits 0; CI does not run it.

What the second run showed (the temporary folder, `/tmp/gp-outbox-live.<random>`, is shortened to `<tmp>`):

| | |
|---|---|
| (a) the call as the model wrote it (the stream's `tool_use`) | `{"audience": "everyone", "channel": "live-check", "files": ["~/report.md"], "text": "live check"}` |
| (b) the input the tool ran with (the stand-in's record) | `{"audience": "everyone", "channel": "live-check", "files": ["<tmp>/srv/live/files/9791f6ec-report.md"], "text": "live check"}` |
| (c) the attachment the stand-in read from `files/` | sha256 `9a64f63beee0…`, the same as `~/report.md`'s; the outbox empty after; the real `outbox-copy` said `ready to send: <8 hex>-report.md (75 bytes)` |
| a missing file (`~/missing.md`) | refused with `Outbox attach: could not read ~/missing.md …`; the stand-in never called |

The stand-in posts nothing. That the real buzz-mcp posts the file (the home file's sha256, under its `<8 hex>-` name) is checked by `adapters/buzz/test/outbox-attach.test.mjs` with `GP_TEST_BUZZ_MCP` set, against the tests' fake relay.

**Which input the transcript keeps: the original.** The `tool_use` block in `claude -p`'s stream-json output and in the session's transcript (`~/.claude/projects/<project>/<session>.jsonl`) both hold `files: ["~/report.md"]`, as the model wrote it. Only the tool saw the `files/` path. The tool's result in the transcript (`stand-in: recorded, nothing posted. read: files[0] 9a64f63beee0 75 bytes from <tmp>/srv/live/files/9791f6ec-report.md`) shows the path that was read.

Before the hook was built, a minimal hook on the same stand-in showed the same on this Claude Code: `updatedInput` changes an MCP tool's input with or without `permissionDecision`; without one, the session's permission rules still apply (with no `--allowedTools`, the call was denied, and the denial recorded the edited input).
