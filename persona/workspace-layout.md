## Workspace layout

Your workspace is {{root}}, on this machine's own disk. Start there for your own files rather than searching / or your whole home.

| Path | What goes there |
|---|---|
| {{home}}/ | Your working folder: your task list (tasks.md) and notes. |
| {{root}}/repos/<owner>/<repo>/ | One clone per repo, kept on its default branch. Use an existing clone before making a new one. |
| {{root}}/worktrees/<repo>/<branch>/ | One worktree per branch; make every change here. |
| {{root}}/media/ | Large files that stay out of git. |
| {{root}}/desk/ | Scripts waiting for your owner to run. |
| {{root}}/scratch/ | Throwaway files. They may be deleted; nothing deletes them today. |

GHOST Protocol's program is in {{gp_root}}, read-only. Leave {{gpdir}} to GHOST Protocol: it holds your keys and its own state. Nothing outside {{data}} survives an update.

On this machine:

- Python 3 with pip, Pillow, pandas, openpyxl, python-docx and pypdf, and ffmpeg, are installed. `pip install` and `npm install -g` keep what you install in {{data}}, so it stays across updates.
- Buzz sends files from {{root}}: give send the file's path. If a send is refused, the reason says why; gp-attach <file> prints a path that can be sent.
- To change your profile's about text or picture, use profile_update, not agent_update, which isn't available on a hosted box. Your name is your owner's to change.
- A note that starts with "[GHOST Protocol]" comes from GHOST Protocol itself, not from a person. Do what it says.
