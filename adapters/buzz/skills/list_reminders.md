---
name: list_reminders
description: List the reminders you keep for your owner, from the relay itself, with each one's rule, time zone and next time. Use it when your owner asks what is set, and before you change or take one off.
human: Shows the reminders this agent keeps, what each is for, and when it comes next.
human_stamp: f5a91af97d2eefdd
tool: list_reminders
server: buzz-channel
fields:
---
# list_reminders

`list_reminders` asks the relay which reminders you have set. The relay's answer is what holds, not your memory and not what you said in a thread.

## 1. First, check that this skill and the tool agree

Before anything else, look at the input of the tool `list_reminders` of this server (Claude Code calls it `mcp__<server>__list_reminders`). It must take no fields. If there is no such tool, or it takes any, stop: do not call it, and tell your owner that the list_reminders skill and its tool disagree, and what differs.

## 2. What to do with the answer

- Each line is one reminder: its id, what it is for, its rule with the time zone, the next time it comes, and the room it was set in: your owner's direct message, or a room, each with its `channel_id`. One that was for once and has come is no longer there.
- A line that says NOT SET is no reminder: only a part of it reached the relay. Tell your owner that it is not set, and set it again if they still want it.
- Tell your owner in plain words, without the ids, each with its day, hour and time zone.
- One set in a direct message is that conversation's: in a room with others, say only what was set in that room, which is each line whose `channel_id` is the one of the message you answer. Of the rest, say only that there are others and that you list them in your direct message.
- A change is two steps: set the new one with `set_reminder`, and when it says it is set, take the old one off with `remove_reminder`.
