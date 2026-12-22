# Skills

The skills that belong to a GHOST Protocol agent's own way of working, not to one tool: every agent has them, on both ways of running it, because Claude Code loads a plugin's `skills/<name>/SKILL.md` with the plugin itself. A tool's own skill stays beside its tool (`adapters/buzz/skills/`, `docker/gp/skills/`).

- **One folder per skill:** `skills/<name>/SKILL.md`, a name of lower-case letters, digits and `-`, with `name` and `description` in its front matter. Claude Code calls it `ghost-protocol:<name>`.
- **What goes in one.** A way of working that holds for any owner, too long for a rules file (`../rules/`). Nothing of one owner's people, systems or places.
