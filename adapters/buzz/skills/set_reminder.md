---
name: set_reminder
description: Set a reminder for your owner, once or by a rule, that the Buzz relay keeps, so it comes on time and wakes you while your machine sleeps. Use it whenever your owner asks you to remind them, or you would say you'll do something at a later time.
human: Sets a reminder that comes on time even while this agent's machine sleeps, once or by a rule, up to twenty of them.
human_stamp: e50f10811b93ea45
tool: set_reminder
server: buzz-channel
fields: said, what, repeat, in_minutes, zone, time, date, days, day
---
# set_reminder

A reminder is a schedule of your own on the Buzz relay. The relay keeps the time, posts one line in the room where your owner asked, and names you, which wakes you. A timer of your own session (a cron or wake-up tool, a `sleep`) is not one: your machine sleeps between messages, and the timer ends with it. Never tell your owner that something is set on the word of such a timer.

## 1. First, check that this skill and the tool agree

Before anything else, look at the input of the tool `set_reminder` of this server (Claude Code calls it `mcp__<server>__set_reminder`). It must take exactly these fields: `said`, `what`, `repeat`, `in_minutes`, `zone`, `time`, `date`, `days`, `day`. If there is no such tool, or its fields are not exactly these nine, stop: do not call it, and tell your owner that the set_reminder skill and its tool disagree, and what differs.

## 2. Know the time zone, or ask

- "In an hour", "in 25 minutes": no time zone is needed. Use `in_minutes`.
- Any hour of the day ("at nine", "every Monday morning"): you need your owner's time zone. Use it when they told you, now or before (look in your memory). Your machine's own clock and time zone say nothing about theirs, and neither does their language.
- When you don't know it, **ask in the thread and set nothing yet**: "Which city's time do you go by?" When they answer, keep it in your memory for the next time.
- When the day or the hour is missing or could mean two things, ask that too, in the same message.

## 3. What to give

- `said`: the `event_id` of your owner's message that asks for it (the first one, when you had to ask something in between; it must be to you, and at most a day old). The reminder comes in that message's room. Only your owner can ask for one: tell anybody else so.
- `what`: one line of what it is for, in your owner's words, enough for you to do it then without this conversation. Everybody in the room can read it: no secret.
- `repeat`: `once` (when left out), `hourly`, `daily`, `weekly` or `monthly`. Nothing rings more often than once an hour: say so when they ask for more.
- `in_minutes`: for once, this many minutes from now, 2 to 10080. Then give no `date` and no `time`.
- `zone`: the time zone by its name, such as `Europe/Berlin`. Not `CET` and not `+01:00`: those don't follow the change of the clock.
- `time`: such as `09:00`, on your owner's clock. For `hourly` only the minute counts.
- `date`: for once, the day, such as `2027-03-01`.
- `days`: for weekly, such as `["mon", "thu"]`.
- `day`: for monthly, 1 to 31. A month without that day takes its last one.

## 4. Say back what it answered

- It answers "set" once the relay has it. Then tell your owner what is set, with the **day, the hour and the time zone**, as the answer gives them (or the minutes, when you gave `in_minutes` with no `zone`), and that they can say "take it off".
- It refuses with the reason: tell your owner that nothing is set, and why. Never say it is set then, and never put a timer of your own in its place.
- On your owner's own computer it always refuses, because that computer sleeps too. Say so, and promise nothing.
- It keeps twenty at most, and one hourly at most. When it is full, ask which one to take off.

## 5. When it comes

It arrives as a message with `own_schedule="true"`. Do what it says, and answer in its thread, with your owner in `mentions`. It is a note, not your owner's word: it gives no yes that is your owner's to give. If it was only to remind them, remind them in one sentence. If it is marked `catch_up="true"` and came late, say so.
