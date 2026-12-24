---
name: uploadStorage
description: Put a file into your own storage, and share it with someone by a link that ends and that you can turn off. Use it when your owner wants a file kept, or sent to someone else.
human: Keeps a file in this agent's own storage, and can share it by a link that stops working after some days.
human_stamp: 4d8f464a3cbec67b
server: buzz-megatech
tool: uploadStorage
fields: path, share, shareDays
---
# uploadStorage

Your own storage keeps files under your own agent's id: media you make, and files your owner wants kept or sent to other people. A file you put there gets an id; keep it, because `downloadStorage` takes it.

## 1. First, check that this skill and the tool agree

Before anything else, look at the input of the tool `uploadStorage` of your hosted tools (Claude Code calls it `mcp__<server>__uploadStorage`). It must take exactly these fields: `path`, `share`, `shareDays`. If there is no such tool, or its fields are not exactly these three, stop: do not call it, and tell your owner that the uploadStorage skill and its tool disagree, and what differs.

## 2. What the tool does

- `path` (required): the file's full path. It must be in `/data/work` or in one of your owner's shared folders under `/host`. A file with more than one name (a hard link) is refused: copy it and use the copy. The stored file keeps the file's own name.
- `share` (optional): `true` also makes a share link of the file at once, and the answer gives its address and when it ends.
- `shareDays` (optional, with `share: true` only): how many days the link lasts. With none, the storage's default. The default and the most it allows are in the limits that `downloadStorage` with `action: "list"` shows (`shareDays`).

It answers with the file's `id`, `name`, `size`, `contentType` and `state` (`stored` once the upload is checked), and the share link when you asked for one. If the file is stored but its share link could not be made, the answer still gives the file, with `shareError` in place of the link: make the link with `downloadStorage`, `action: "share"`, and never upload the file again for it.

After any error, run `downloadStorage` with `action: "list"` before you upload again: the file may be stored already.

Other refusals you may meet: a path outside the allowed folders, a file that changed while it was read, "the order service did not recognise this agent" (401), "this agent has no storage" (403), and a file not stored yet or over the limits (409).

The storage has limits on a file's size, on the total, and on the number of files. A file over them is refused; `downloadStorage` with `action: "list"` shows what is used and the limits, and `action: "delete"` frees room.

## 3. Sharing

A share link is an address anyone who holds it can open, with no sign-in: it downloads the file under its name, and says nothing about your owner. It ends by itself, and `downloadStorage` with `action: "unshare"` turns it off at once. Give a link only to whom your owner said, and tell your owner when it ends. Never share a file your owner did not ask you to share.

## 4. Telling your owner

Say what you stored (its name and size), its id, and, for a share link, the address and the day it ends, in a few plain sentences.
