---
name: task_update
description: Change the title or staffing line (assignee, reviewer, runs_on) of a Buzz task root you opened with task_open, by editing that message. Use it when a task's title or who works on it changes.
human: Edits the title or the "who works on it" line of a Buzz task message this agent opened itself.
human_stamp: 588fae5434afa65a
tool: task_update
server: buzz-channel
fields: id, ref, title, assignee, reviewer, runs_on
---
# task_update

`task_update` edits one Buzz message: the root of a task you opened with this server's `task_open`. It publishes an edit of that message (as Buzz's app edits one) and updates its entry in your task index. It changes no tracker issue and no task on any other server, even one that has a tool of the same name: it is the Buzz root alone.

## 1. First, check that this skill and the tool agree

Before anything else, look at the input of the tool `task_update` of this server (Claude Code calls it `mcp__<server>__task_update`). It must take exactly these fields: `id`, `ref`, `title`, `assignee`, `reviewer`, `runs_on`. If there is no such tool, or its fields are not exactly these six, stop: do not call it, and tell your owner that the task_update skill and its tool disagree, and what differs.

## 2. What the tool does

Name the root with one of:

- `id`: the root's event id, 64 hex characters. Any root of your task index, done ones included.
- `ref`: instead of `id`, the ref of its root that is not closed. When more than one root that is not closed has that ref, it is refused: name it by `id`.

Then give what changes, at least one:

- `title`: the new title. It cannot be cleared.
- `assignee`, `reviewer`, `runs_on`: the staffing line. `""` clears a field; a field left out stays as it is.

## 3. What it refuses, and what the answer means

- A root that `task_open` did not open is refused ("no such root in the task index"): it never edits someone else's message, or a root you only set with `task`.
- The answer says whether the root's text was edited (`root edited`, or `root text unchanged` when nothing in it changed) and that the index was updated. It says the edit was published; how each Buzz client shows an edit is the client's.
- A done root can still be edited by `id`. Do that only to correct it, never to give it new work: new work gets a new root.
- It changes neither the root's state (that is `task`) nor its detail, the first reply: never use it to rewrite what a task is.
