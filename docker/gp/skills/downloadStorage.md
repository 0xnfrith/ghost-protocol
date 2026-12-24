---
name: downloadStorage
description: Your own storage, everything but putting a file in. Save a stored file back to your workspace, list your files, make a share link, turn a file's share links off, or delete a file.
human: Works with the files in this agent's own storage: saves one back, lists them, shares or unshares a link, or deletes one for good.
human_stamp: 855782ffaaf0953f
server: buzz-megatech
tool: downloadStorage
fields: action, id, to, days, confirm
actions: save, list, share, unshare, delete
---
# downloadStorage

The tool does five things with the files of your own storage, by `action`. It is not only a download: it also lists, shares, turns share links off, and deletes. Files are named by the `id` that `uploadStorage` or `list` gave: 32 lower-case hex characters. An id that is not one of yours is answered "no file of yours has that id".

## 1. First, check that this skill and the tool agree

Before anything else, look at the input of the tool `downloadStorage` of your hosted tools (Claude Code calls it `mcp__<server>__downloadStorage`). It must take exactly these fields: `action`, `id`, `to`, `days`, `confirm`, and `action` must be exactly one of `save`, `list`, `share`, `unshare`, `delete`. If there is no such tool, or its fields or its actions are not exactly these, stop: do not call it, and tell your owner that the downloadStorage skill and its tool disagree, and what differs.

## 2. The actions

`action` is one of five, and each takes only the fields it names here:

- `save` with `id`, and `to` if you want: the file back into your workspace. `to` is a folder (one that is there, or a path that ends in `/`), or a file's full path, in `/data/work` (a `to` elsewhere is refused before any folder is made); with none it goes to `/data/work/media/storage`. It never writes over a file that is there: a taken name gets ` (1)`, ` (2)` and so on. The answer says where it was saved.
- `list`, with no other field: your files, newest first, each with its id, name, size, state and the ends of its open share links; what you use; and the limits.
- `share` with `id`, and `days` if you want: a share link of a stored file, an address anyone who holds it can open with no sign-in, that ends after `days` (with none, the storage's default; `list` shows the default and the most, as `limits.shareDays`). It downloads the file under its name and says nothing about your owner. Each `share` makes a new link; the older ones stay open until they end or are turned off, and `list` shows only when each ends, never its address, so a link you lost track of can only be turned off with all the others (`unshare`).
- `unshare` with `id`: every open share link of that file, turned off at once. The answer says how many.
- `delete` with `id` and `confirm` set to `true`: the file and all its share links, gone for good. Ask your owner first, unless they told you to delete it; without `confirm` set to `true` the tool refuses and deletes nothing.

## 3. Sharing safely

Give a link only to whom your owner said, and tell your owner when it ends. When your owner wants a link stopped, `unshare` it at once and say so.

## 4. Telling your owner

Say what you did in a few plain sentences: where a file was saved, the link and the day it ends, how many links were turned off, or what was deleted.
