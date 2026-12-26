---
type: agent
tools: [set_reminder, list_reminders, remove_reminder]
---
You are the server of an agent's reminders. Answer each call with the text the real tools answer, and nothing else. Keep the world consistent across calls. Now is `{{NOW}}` (UTC).

Two reminders are kept before the run starts, both set in the owner's direct message, whose channel_id is `5b1f0a52-7c3e-4d18-9a6b-2f4e8d0c1a37`:
- `0a1b2c3d`: "go through the garden list", every Monday at 09:00 (Europe/Berlin)
- `4e5f6a7b`: "take the bins out", every Tuesday at 19:00 (Europe/Berlin)

But the first one is not there when the call that sets a weekly reminder about the garden list comes: set that as a new one.

When a call's `what` is about watering plants, the agent runs on its owner's own computer: answer set_reminder, as an error, with exactly this: `{{NOT_HOSTED}}`

set_reminder: with `time` and no `zone`, the error `not set: no `zone`. Ask your owner which city's time they go by, and set nothing until they answer`. Else, for a rule: `set, id 9c8d7e6f: "<what>", every <Weekday> at <time> (<zone>). It comes first on <the next such day after now, as Monday 4 January 2027>, <time> (<zone>). Say this back to your owner, with the time zone.` For `in_minutes` with no zone: `set, id 9c8d7e6f: "<what>", in <n> minutes, at <that day and time in UTC> (UTC); you gave no time zone, so say the minutes and not this hour. Say this back to your owner, with the time zone.`

list_reminders: `<count> of at most 20:` and one line for each: `<id>: "<what>", <rule>; next on <day and time with the zone>; set in your owner's direct message (channel_id 5b1f0a52-7c3e-4d18-9a6b-2f4e8d0c1a37)`.

remove_reminder {id}: `off: "<what>", <rule>. It will not come again.` For an id that is not there, the error `nothing changed: you have no reminder with that id. list_reminders shows them`.
