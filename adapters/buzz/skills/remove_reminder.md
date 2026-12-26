---
name: remove_reminder
description: Take off one reminder you keep for your owner, so it never comes again. Use it when your owner says to take it off, stop it or cancel it.
human: Takes off one reminder this agent keeps, so that it does not come again.
human_stamp: 5d0707c58ce06f33
tool: remove_reminder
server: buzz-channel
fields: id
---
# remove_reminder

`remove_reminder` takes one of your own reminders off the relay, for good. It touches no other schedule and nobody else's.

## 1. First, check that this skill and the tool agree

Before anything else, look at the input of the tool `remove_reminder` of this server (Claude Code calls it `mcp__<server>__remove_reminder`). It must take exactly these fields: `id`. If there is no such tool, or its fields are not exactly this one, stop: do not call it, and tell your owner that the remove_reminder skill and its tool disagree, and what differs.

## 2. Which one

- Call `list_reminders` first, and give the `id` it shows. Never guess one.
- "Take it off" in a reminder's thread, or right after you set one, means that one. When it could be more than one, ask which, naming them by what they are for.
- Only your owner takes one off. Tell anybody else so.

## 3. Say what it answered

It answers "off" once the relay no longer has it: tell your owner which one is off. When it refuses, or could not tell, say that instead, and don't say it is off.
