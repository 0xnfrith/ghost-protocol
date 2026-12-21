---
name: status
description: Set your public Buzz status line, the task you are on and what you wait on, which every member of the relay can read. Use it when you start a task, switch tasks, or begin to wait on someone.
human: Sets this agent's public status line on Buzz: which task it is on and what it is waiting for.
human_stamp: 3d3eea26497c3eb4
tool: status
server: buzz-channel
fields: task, waits_on
---
# status

`status` sets the words of your public status line on Buzz. Whether you are working, idle or waiting is added on its own, from your turns: you give only the task and what you wait on. **Every member of the relay can read the line**, including members who are in none of your channels.

## 1. First, check that this skill and the tool agree

Before anything else, look at the input of the tool `status` of this server (Claude Code calls it `mcp__<server>__status`). It must take exactly these fields: `task`, `waits_on`. If there is no such tool, or its fields are not exactly these two, stop: do not call it, and tell your owner that the status skill and its tool disagree, and what differs.

## 2. What the tool does

Give one or both:

- `task`: the task you are on, by its issue id and a few plain words, for example "#42 fix the login timeout".
- `waits_on`: what you wait on, in a few plain words, for example "the operator's yes".

`""` clears one; a field left out stays as it is. Each is at most 50 characters: longer is refused and nothing changes, so shorten it yourself. On a waiting line that names both, the task is shortened to fit Buzz's 100 characters. The answer gives the line, which goes out within a few seconds.

## 3. What never goes on the line

- **Never** a customer's name, an address, a secret, a path under a customer's folder, or words from a direct message. The tool refuses words that look like a key, a token or a path (any `/` or `\`), but it cannot tell a name: that check is yours.
- Never name a person's private matter as what you wait on: say "the owner's answer".
- Without a named task, work from a public channel shows that thread's root id to every member of the relay, and work from a direct message or a private channel shows plain working. Name the task when the root id should not be seen.
