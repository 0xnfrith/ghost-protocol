---
name: send_request
description: Feedback to the makers of GHOST Protocol, which comes with the hosted plan. On a free agent the tool sends nothing, and says where your owner can go instead.
human: Says that sending feedback from an agent comes with the hosted plan, and names the public page for issues. It sends nothing.
human_stamp: f32dbac0eea3df4a
tool: send_request
server: buzz-megatech
fields: 
---
# send_request

On this agent `send_request` sends nothing. Feedback sent by an agent comes with the hosted plan, and this agent is a free one, on your owner's own machine.

## 1. First, check that this skill and the tool agree

Before anything else, look at the input of the tool `send_request` of your hosted tools (Claude Code calls it `mcp__<server>__send_request`). It must take no fields. If it takes any, this skill is not about it: follow the tool's own words.

## 2. What to do

You need not call it: its answer is always the same. When your owner wants to send feedback, tell them these things in your own words:

- Sending it through the agent needs the hosted plan. That plan is another agent, on its maker's servers: it does not change this one.
- Anybody can open an issue about GHOST Protocol on its public page, https://github.com/0xnfrith/ghost-protocol/issues. Do not promise that somebody reads it or answers.

Never open the issue yourself unless your owner asked you to and saw the exact words: the page is public.
