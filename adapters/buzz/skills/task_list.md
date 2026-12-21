---
name: task_list
description: List Buzz task roots by state (open by default), with each root's channel, id and first line. Use it when someone asks what is open, or before you open a task, to find the root it may already have.
human: Lists the Buzz task messages that are still open (or done, or urgent), newest first, with a link to each.
human_stamp: e02b8ebd5529d512
tool: task_list
server: buzz-channel
fields: channel, state, ref, assignee, origin, max
---
# task_list

`task_list` lists task roots, newest first, from the state reactions you set and from your task index (the roots `task_open` opened). Each line has the root's channel id, its event id and its first line; a root opened with `task_open` shows its title, ref, staffing and origin instead.

## 1. First, check that this skill and the tool agree

Before anything else, look at the input of the tool `task_list` of this server (Claude Code calls it `mcp__<server>__task_list`). It must take exactly these fields: `channel`, `state`, `ref`, `assignee`, `origin`, `max`. If there is no such tool, or its fields are not exactly these six, stop: do not call it, and tell your owner that the task_list skill and its tool disagree, and what differs.

## 2. What the tool does

All fields are optional.

- `channel`: only this channel id. Without it, every channel you listen in and every channel of your task index.
- `state`: `open` (the default: open and emergency), `emergency`, `done`, `none` or `all`. `none` finds only roots of your task index that have no state reaction.
- `ref`: only the roots opened with this ref.
- `assignee`: only the roots with this assignee.
- `origin`: only the roots opened from this Buzz message link.
- `max`: the most lines, 1 to 200; 20 by default.

## 3. Reading the answer

- **The list is cut at `max` lines.** A longer one ends with a line `- and N more`: raise `max` to see them all, and never report the shown lines as the whole list while that line is there.
- **Its window.** It reads your newest 500 reactions in each channel. A root opened with `task_open` is never lost however old it is; a root you only set with `task` is listed while its reaction is in that window, and a line at the end says when older roots may be missing.
- The first line of a root shows only for roots you or a trusted person wrote.
- The state is always the relay's reaction. A root where your task index disagrees is marked `(drift: ...)`: trust the reaction, and fix the state with `task` if it is wrong.
- When someone asks what is open, answer with this list, one line per open root with its link.
- Never answer "nothing is open" from memory: call this, and say "that is everything" only when the list has no `- and N more` line.
- It lists the roots you set a state on and the roots you opened, not every task of your team: never present it as anyone else's list.
