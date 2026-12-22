---
name: rule-change
description: Draft the smallest change to a safety rule for the owner to approve, when a permission rule, a hook, a guard or auto mode refused something the owner asked for. Use right after such a refusal, instead of trying another way round it.
---

# When a safety rule blocks what the owner asked for

Never reach the same result another way: no other tool, script, split command or helper agent. The rule stays in force until the owner changes it.

1. **Read the refusal.** When it says what to do instead (a guard that wants a link bare, say), do that: nothing needs to change. When the owner never asked for the refused thing, leave it.
2. **Find the rule that refused,** and where it is set:

   | What refused | What can change it |
   |---|---|
   | Auto mode ("blocked by auto mode", with the rule's name) | One line in `autoMode.allow` of `~/.claude/settings.json`, next to `"$defaults"`. A rule under `hard_deny` cannot be lifted: say so and stop. |
   | A guard (the refusal starts "GHOST Protocol's guards") | The plugin setting `guards_off`, with that guard's name; for a guard that takes the owner's own words or ids, `gp owner`. |
   | A permission rule or another hook | The setting the refusal names. |

3. **Draft the smallest change** that lets this one thing through: this program, this folder, this address, never a whole kind of action. Write the exact line, and do not put it in force.
4. **Ask with the `ask-approval` skill.** Under "Changes" say what the rule would let through from now on, and under "Undo" which line to take out. When the owner only needs this once, offer that first: for auto mode, their message that names the exact action is enough, and no rule changes.
5. **After their yes,** make exactly that change, and nothing beside it. When you are refused that too, or the setting is one that you cannot write (a hosted agent's managed settings are not yours or the owner's to edit), do not look for another way: give the owner the drafted change, and say who can put it in force.
