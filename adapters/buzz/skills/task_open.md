---
name: task_open
description: Open a new task as a Buzz message: post a short root, post its detail as the first reply in its thread, set the root open and record it in your task index. Use it when new work needs a thread of its own.
human: Starts a new task on Buzz: posts a short title message, puts the full details in its thread, and marks it open.
human_stamp: f2ccaed9d5d5a204
tool: task_open
server: buzz-channel
fields: title, detail, ref, ref_url, assignee, reviewer, runs_on, origin, mentions, channel
---
# task_open

`task_open` opens a task as a Buzz message, in four steps: it posts a short root (the title, and with an assignee a second line naming who does it), posts `detail` as the first reply in that root's thread, sets the root open, and records it in your task index. It only posts on Buzz: it makes no tracker issue and no task on any other server, even one that has a tool of a similar name.

## 1. First, check that this skill and the tool agree

Before anything else, look at the input of the tool `task_open` of this server (Claude Code calls it `mcp__<server>__task_open`). It must take exactly these fields: `title`, `detail`, `ref`, `ref_url`, `assignee`, `reviewer`, `runs_on`, `origin`, `mentions`, `channel`. If there is no such tool, or its fields are not exactly these ten, stop: do not call it, and tell your owner that the task_open skill and its tool disagree, and what differs.

## 2. What the tool does

- `title` (required): one line, at most 120 characters.
- `detail` (required): the first reply: what the task is, in full.
- `ref` (optional): the work's id elsewhere, such as an issue's (letters, digits and `# . _ : -`, at most 64).
- `ref_url` (optional): its `https://` address, at most 200 characters.
- `assignee` (optional): who does it, at most 64 characters. `reviewer` and `runs_on` (where it runs) need an assignee.
- `origin` (optional): the Buzz message link where the task was asked for.
- `mentions` (optional): public keys to tag on the first reply, at most 20, never your own.
- `channel` (optional): the channel to post in, instead of the task channel setting. With neither, it is refused.

Plain words only: text that looks like a key, a token or a path (any `/` or `\`) is refused in the title, the ref and the staffing, and a secret key or a token is refused in `detail`.

## 3. Reading the answer, and never posting twice

- **An error answer means nothing was posted.** Fix what it says and call it again.
- **Once the root is posted, the answer is never an error,** even when a later step failed. It then starts `posted` and lists each step not done (`not done: ...`) with how to finish it. Finish those steps as it says, and **never call `task_open` again for that task**: a second call posts a second root.
- The answer gives the root's channel, its id, the first reply's id and the root's link. Work in that thread.
- **Give `ref` whenever the work has one.** A ref that already has an open root in your own task index is refused, and that root is returned: work there. Without a ref nothing catches a second call. The check reads only your own index, so another agent with the same ref is not caught.
