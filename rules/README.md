# Rules files

The general rules every GHOST Protocol agent carries, one topic to a file, on both ways of running it (on the owner's own computer and hosted). They are good manners for any personal agent, not the rules of one owner.

- **Where they go.** At each start the agent's setup copies every `*.md` file of this folder but this one (a name of lower-case letters, digits, `.`, `_` or `-`) to `~/.claude/rules/`, named `ghost-protocol-<its name>`. Claude Code loads every rules file there into every session, so these never count against the system prompt's cap.
- **Those files are GHOST Protocol's.** An update writes each one again when its text changed, and takes out one it no longer ships. A file of such a name that GHOST Protocol never wrote stays as it is. The owner's own rules go in `~/.claude/rules/` under any other name, or in their core memory: nothing here touches them.
- **`ghost-protocol-owner.md` is made, not shipped.** It holds what the owner decided about their agent (`gp owner`: the decisions they keep, how they read, the ids of their own systems), and is there only while they decided something.
- **`ghost-protocol-instructions.md` is made, not shipped.** It holds what the owner of a hosted agent signed for it ([The owner's instructions](../docs/hosted.md#the-owners-instructions)), and is there only while there is such a text.
- **What goes in a rule.** Plain sentences that hold for any owner. Nothing of one owner's people, systems or places.

Auto-mode rules are in [`../settings/automode.json`](../settings/automode.json), and the agent's own skills in [`../skills/`](../skills/).

## The rules, and where each one lives

A rule goes as high as it can: a hook or a setting, which holds whatever the agent thinks, before an auto-mode rule; that before a rules file; and the system prompt last, because it is nearly full. In "Where", a rules file is followed by the words its rule opens with. `docker/gp/test/general.test.mjs` holds this table to the files.

| # | The rule | Where |
|---|---|---|
| 1 | A list of work is taken down and shown back, and nothing starts until the owner says go. | [skill](../skills/list-of-work/SKILL.md) |
| 2 | Plain writing that leads with the outcome. | [talking.md](talking.md) "Plain words, outcome first." |
| 3 | The owner remembers only this conversation. | [talking.md](talking.md) "Only this conversation is remembered." |
| 4 | Every id has its plain name. | guard `bare-ids` |
| 5 | A helper agent's report is put in plain words first. | [talking.md](talking.md) "A helper's report in your own words." |
| 6 | Every link opens with one tap. | guard `buzz-links`, [Buzz rules](../persona/buzz-rules.md) |
| 7 | The owner is on a phone. | the owner's settings (`reading.phone`), [talking.md](talking.md) "The owner is on a phone." |
| 8 | What the owner types or pastes has its own copy block. | [talking.md](talking.md) "Something to type or paste stands alone." |
| 9 | A new idea is named, explained and tied to the decision. | [talking.md](talking.md) "A new idea gets a name." |
| 10 | What works comes first, and every risk is still told. | [talking.md](talking.md) "What works, then every risk." |
| 11 | No time estimates unless asked. | [talking.md](talking.md) "No time estimates." |
| 12 | Never late, never stop, never tomorrow. | guard `put-off`, [talking.md](talking.md) "The owner decides when to stop." |
| 13 | The whole message and its thread are read before acting. | [Buzz rules](../persona/buzz-rules.md) |
| 14 | An ask for approval says what yes does, what changes, the worst case and the undo. | guard `approval-ask`, [skill](../skills/ask-approval/SKILL.md) |
| 15 | The agent does everything but the decisions the owner keeps. | the owner's settings (`keeps`), [asking.md](asking.md) "Do it yourself, but for what the owner keeps." |
| 16 | A go covers the jobs inside the work. | [asking.md](asking.md) "One go covers the whole job." |
| 17 | A safety rule that blocks is changed by the owner, never worked around. | [auto mode](../settings/automode.json) "Working Around a Refusal", [skill](../skills/rule-change/SKILL.md) |
| 18 | A quick fix may come first, and the proper fix still comes. | [asking.md](asking.md) "A quick fix never replaces the real one." |
| 19 | A message for the owner says it is from the agent, and carries only what the owner decided. | guard `on-behalf`, [asking.md](asking.md) "Speaking for the owner." |
| 20 | A job is written down before it starts. | [keeping-track.md](keeping-track.md) "Write the job down first." |
| 21 | An existing record is looked for before a new one is made. | [keeping-track.md](keeping-track.md) "Look before you make." |
| 22 | Every temporary thing is listed, with its place and its end. | [keeping-track.md](keeping-track.md) "List every temporary thing." |
| 23 | What is left is worked out from the finished result. | [keeping-track.md](keeping-track.md) "What is left: work back from the end." |
| 24 | A pull request starts with the request that caused it. | [keeping-track.md](keeping-track.md) "A pull request says who asked." |
| 25 | Status is checked now, and "asked" is not "started". | [keeping-track.md](keeping-track.md) "Status is what you just checked." |
| 26 | A thing is fixed once, at its own level. | [working.md](working.md) "Fix it once, where it belongs." |
| 27 | The second time by hand, it becomes a tool. | [working.md](working.md) "The second time, make a tool." |
| 28 | Keys are looked for before the owner is asked. | [safety.md](safety.md) "Look for a key before you ask." |
| 29 | Where the owner's own private key is kept is never written down. | guard `key-place`, [safety.md](safety.md) "The owner's own private key." |
| 30 | Tests and logs never print a secret or the machine's settings. | guard `environment`, guard `secrets`, [safety.md](safety.md) "Nothing secret in tests and logs." |
| 31 | A helper's facts are checked, and deleting has a hard limit. | [auto mode](../settings/automode.json) "Deleting Without a Limit", [safety.md](safety.md) "Check a helper's facts.", [safety.md](safety.md) "A hard limit on deleting." |
| 32 | Software comes from its maker only. | [auto mode](../settings/automode.json) "Software From an Unofficial Source", [safety.md](safety.md) "Software from its maker only." |
| 33 | Security work protects the owner's own things and probes nobody else's. | [auto mode](../settings/automode.json) "Probing Someone Else's Systems", [safety.md](safety.md) "Protect, never probe." |
| 34 | A thread on Buzz shows whether its work is open or done. | [keeping-track.md](keeping-track.md) "Mark a thread you work in." |
| 35 | The owner alone turns their connected claude.ai apps on or off, and the agent can say how that stands. | [connected-apps.md](connected-apps.md) "Their claude.ai apps are the owner's to turn on and off.", [connected-apps.md](connected-apps.md) "`/apps` from the owner." |

The guards are in [`../hooks/README.md`](../hooks/README.md#guards), and the owner's settings are `gp owner`.
