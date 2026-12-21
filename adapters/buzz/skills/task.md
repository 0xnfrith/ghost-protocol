---
name: task
description: Set a Buzz task root's state (open, done, emergency or none) with a reaction on that top-level message. Use it when a task's thread opens, ends, turns urgent, or a done was set too early.
human: Marks a Buzz task message as open, done or urgent, so everyone can see which threads still have work left.
human_stamp: 62dd465fecf6001e
tool: task
server: buzz-channel
fields: channel, id, state, reopen
---
# task

A task root is a top-level Buzz message that stands for one task: its thread is the work. `task` gives that message its state, as a reaction from you, and replaces your earlier state reaction on it. It is the one Buzz task tool that works on any root in the channel, whoever wrote it and whether or not `task_open` opened it.

## 1. First, check that this skill and the tool agree

Before anything else, look at the input of the tool `task` of this server (Claude Code calls it `mcp__<server>__task`). It must take exactly these fields: `channel`, `id`, `state`, `reopen`. If there is no such tool, or its fields are not exactly these four, stop: do not call it, and tell your owner that the task skill and its tool disagree, and what differs.

## 2. What the tool does

- `channel` (required): the channel id (`channel_id`) the root is in.
- `id` (required): the root's event id, 64 hex characters. It must be a top-level message on the relay in that channel: a reply's id is refused with the id of its thread's root, and an id that is not there (a typo) is refused, so a wrong id never reads as success.
- `state` (required): `open` (something is left in its thread), `done` (nothing is left, and the thread's last message says why), `emergency` (still open, and urgent) or `none` (no state).
- `reopen` (optional): `true` only to correct a done that was set too early. It lets `done` move to `open`, `emergency` or `none`, and only once you have replied in that root's thread since it was set done, saying why it is not done.

It answers with one line: the root and its new state. A note in brackets after it says what else happened, such as a task index that could not be written; the state is set all the same.

## 3. Rules that hold

- A done root is never reopened for new work. New work gets a new root (`task_open`, or a new top-level message you set open), with a link from the old thread.
- Set `done` only when nothing is left, and make the thread's last message say why: finished, answered, or moved (with the new root's link).
- Never set `done` while a question in its thread is still unanswered.
- It changes only your own state reaction: it never edits or deletes anyone's message.
- To correct a premature done: first reply in its thread with why it is not done, then call `task` with the new state and `reopen: true`. Without that reply it is refused.
- The state is the relay's reaction, read by everyone in the channel: set it for the root you mean, in its own channel.
