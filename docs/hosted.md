# A hosted agent

A hosted agent is a GHOST Protocol container that an **order service** made for someone. It starts with two values and nothing else, and becomes the agent its order describes: the service gives it its key, relay, owner, senders and a skills pack. The quick start has the usual way, where the person makes the key themself.

## Start

```
docker run -d --name gp-agent -v gp-agent-data:/data \
  -e GP_BOOT_TOKEN=<the boot token> -e GP_ORDER_URL=<the order service's address> <image>
```

- `GP_ORDER_URL` is the order service's address alone: `https://`, with no path, query, user or password. `http://` is taken only for this machine's own loopback (`localhost`, `127.x.x.x`, `[::1]`), for tests.
- `GP_BOOT_TOKEN` is 32 lower-case hex characters. The order service gives a token once, and it ends after fifteen minutes whether it was used or not.
- With neither value, and on a volume never booted, `gp hosted start` prints `GP_HOSTED=none` and does nothing. A token on a volume that already has an agent key of its own is ignored. The entrypoint unsets both values after it reads them; the address stays in `/data/.gp/hosted.json`.
- An order service that can not put values in the container's environment, because an environment value stays in what `docker inspect` shows, gives the same two values as a file instead: see "The boot file" below.

## What it does

| Step | What happens |
| --- | --- |
| Boot, once | `POST /v1/machine/boot` with the token. The service answers the agent's secret key and config to this one request. The key is written to `/data/.gp/agent.key` (mode 0600) **before** anything else is checked, because a lost answer has no second one. |
| Every start | `GET /v1/machine/config`, a NIP-98 event signed by the agent's own key, then the checks below, then the same setup as any agent. A volume that was booted starts even when the order service does not answer or answers 5xx (`GP_PACK=unchecked`), with what it has; any other failure, a 401 included, stops it, so an ended order stops the agent. |
| While it runs | The same pull every few minutes, so a new sender or pack arrives without a restart. The entrypoint reports `online` at the agent's start, then after each good pull once the agent runs, `error` after a failed one, and `stopping` when it is stopped (`gp hosted heartbeat`, `POST /v1/machine/status`). It also reports `busy` and `idle` (below). |

The token is read from the environment, sent once and never written. The key is in the agent's volume and nowhere else: not in an env file, a log, the image or a command's output. A boot that fails after the token was spent has no second answer: its order must be ended and made again.

## The boot file

`GP_BOOT_FILE` names a file that holds the two values, one to a line, in either order:

```
GP_BOOT_TOKEN=<the boot token>
GP_ORDER_URL=<the order service's address>
```

- It stands in for the environment only on a volume with nothing yet, and a value in the environment wins. A volume with a key of its own ignores it.
- It is read as a plain file of at most 4 KiB: a link at the name is never followed, and a file with any other line, or a line twice, is refused with `GP_ERROR=bad-boot-file`. A refusal says which line, never what it held.
- It is removed once the token is spent (`GP_BOOTFILE=wiped`): the order service answered 200, which put the key in the volume, or 401, which says the token was spent already. It stays at every other end: nothing was sent (`bad-order-url`, `bad-boot-token`), nothing answered (`order-unreachable`), or any other answer, a 5xx that the service gave before it spent the token among them (`boot-failed`). So a start that comes before the network, or while the service is down, asks again within the token's fifteen minutes. `GP_BOOTFILE=kept` says it could not be removed, and the side that made it has to remove it. On a volume that was booted already, a file that is still there is removed at the next start.
- An agent started before its file is there, or while it is empty, waits for it (`waiting-for-boot`), three seconds at a time. A file with no line of the two, blank lines alone, is refused like any other that is not one (`bad-boot-file`).

## Busy and idle

The agent tells its order service when it has work, so that an order service that stops a quiet machine never stops one that is working. `gp hosted pulse` looks every fifteen seconds and reports `busy` when the agent is:

- in a turn, from the marker that the turn-state hook keeps (a marker hours old is a turn that never ended, and counts for nothing: `GP_BUSY_MAX_MINUTES`, 480);
- waiting for its owner's Claude sign-in (`needs-claude`);
- running a job a turn left behind: a process whose name matches the pattern in `GP_BUSY_PROGRAMS`, or whose first three words match `GP_BUSY_SCRIPTS`. The image's maker sets both patterns (a render, a transcription, a browser); with neither set no job counts.

A `busy` report is repeated every minute while it holds, and one `idle` follows it when it ends. While the agent has work, `online` and `error` are sent as `busy` too, whoever asks (the heartbeat, the report at the agent's start, `gp hosted report`): the service keeps one value, and stops a quiet machine by it, so a beat that came in the middle of a job must not hide the job. `stopping` and `idle` are sent as they are. A report the service did not take is sent again at the next look. `GP_PULSE=busy|idle|quiet` and `GP_BUSY=<why>` say what a look did.

## What it refuses

- **A config whose first sender is not the owner**, whose attestation is not the owner's valid NIP-OA tag for this agent's key, or whose owner is not the one the first boot set: an owner never changes.
- **A relay that resolves to a private, loopback or link-local address** (IPv4 and IPv6, an IPv4 address inside an IPv6 one counting as itself, and the other ranges that are not the public internet's). Every address the name resolves to is checked, and a name that does not resolve is refused. The agent never connects to it, and the refusal is a start that ends in `error`. The check is of the moment it is made, at each start and each pull, and the programs that connect resolve the name again when they do. So the relay must also be reached over TLS (`wss://` or `https://`; a plain `ws://` relay is refused, `relay-not-tls`): a name that changes its answer after the check reaches no server that has no certificate for the relay's own name.
- **A skills pack whose SHA-256 is not the one the config names**, or that is not what a pack is (below). Nothing is written from a pack that is refused, and the pack that was installed stays.

## Who may speak to it

The first sender of the config is the **owner**: the one allowed, trusted and operator sender, matching the config's owner and the attestation's signer. Every other sender is in one file, `/data/.gp/allowlist.json`, which the adapter reads again whenever it changes.

```
docker exec gp-agent gp allow list
docker exec gp-agent gp allow add <public key, hex or npub1>
docker exec gp-agent gp allow remove <public key>
```

`gp allow` never touches the owner. The service's other senders are `order` entries that each pull rewrites, so removing one by hand is refused; the ones added by hand are `local` and stay.

## The skills pack

The config's `pack` is `{ name, sha256, url, expiresAt }`, or `null`. The pack is a `.tar.gz` of **skill folders**, each with a `SKILL.md`. It is fetched from `url`, which must be on the order service's own origin, with no redirect, and is held to `sha256` as it arrives. The address is a bearer link that lives a few minutes: it is never printed or kept.

A pack is plain files and folders. A link, a device, an extended header, a path that is absolute or climbs, a header whose checksum is wrong, or more than 64 MiB downloaded, 128 MiB unpacked, 2,000 files, 16 MiB in a file or 8 folders deep refuses the whole pack. Make one with `tar -czf pack.tar.gz <skill folders>`: GNU tar's own format and `--format=ustar` are read (GNU's header has no prefix field, and a ustar prefix is joined to the name and checked with it), and `--format=pax` is refused for its extended headers.

Each folder is put at `/data/.claude/skills/<name>` as real files. A skill that is already there, a link included, and is not from the pack's earlier version is the owner's own: the pack is refused rather than replace it. The skills of the earlier version that the new one lacks are removed. `/data/.gp/pack.json` records what is installed, so the same pack is not fetched again.

## The owner's Claude sign-in

A hosted agent that has no Claude sign-in waits for one (`needs-claude`), and its owner is not at a terminal, so it asks them on Buzz: the entrypoint starts `gp claude signin-buzz` beside the wait.

- It opens the owner's DM with the agent (with buzz-mcp's own `dm` tool, as the agent), posts the sign-in link there and reads the code the owner pastes back. The code goes to the sign-in that made the link, which alone can use it. A code of an older link is answered with the current link. A code that Claude does not take, or a message of the owner's that asks to "sign in to Claude" or says `/login`, gets a fresh link.
- Only the owner's messages in that DM count, and the sign-in reads them for a code and for that request, and for nothing else. A message counts only when its signature checks under the owner's key: what a relay answers is not believed until it does. An owner who writes other words meanwhile gets the link again, at most every five minutes.
- What the owner wrote while the agent waited stays on the relay, and the agent reads it when it starts: the wait makes the channel's cursor as it begins, so that the first catch-up goes back to there. The messages that were the sign-in's (the codes and the requests for a link) are marked as delivered, so that the agent never reads a spent code as its owner's words.
- It ends when the agent is signed in, by this or by any other way, and says so in the DM. What it handled is kept in `/data/.gp/signin.json`, so that a restart answers nothing twice. A relay that does not answer is tried again, and said once in `/data/.gp/signin.log`. Waiting for the owner counts as work (above), so a machine is not stopped while the owner takes their time.

## The machine's Zernio key

The config's `zernioKey` is the key of the machine's own Zernio profile, for the skill that posts to its owner's accounts once the owner says to publish. It is a string of 16 to 400 letters, digits, `_`, `.` and `-`, or null (a config with a key that is not one is refused). It is kept in `/data/.gp/zernio-key`, readable by the agent's user alone, and replaced when the service gives a new one; it is gone when the service says none. It is never printed.

It is also Zernio's own tools for the agent's claude: an entry `zernio` among the user-level MCP servers of Claude Code's file (`/data/.claude.json`), `https://mcp.zernio.com/mcp` with the key as its bearer. The tools post only to the machine's own profile, because the key is that profile's alone. The entry is put in while the service gives a key, replaced when the key changes, and taken out when it gives none; the rest of the file is left as it is, and a file that is not a JSON object is left alone. Claude reads it at its start.

## The owner's onboarding

The config's `onboarding` is the questions a hosted agent asks its owner once, right after its first Claude sign-in, before any work: `{ version, intro, questions: [{ id, text }], done }`, 1 to 20 questions, every text 1 to 2000 characters, an id of letters, digits, `_` and `-`. They are kept in the volume (`/data/.gp/onboarding.json`); questions that are not of that shape are taken as none and never stop the agent from starting.

```
gp onboarding status           GP_ONBOARDING=none|pending|done, and how many are answered
gp onboarding next [--json]    the next question (the intro too, before the first); when all are answered, the closing text
gp onboarding answer <id>      the owner's answer, on stdin
```

The agent does the asking, in its own words. At each start of the agent, until the onboarding is done, a note typed into its claude tells it to begin or go on with `gp onboarding next` (the note comes before an offer of an update). The answers are kept as the owner's words in `/data/.gp/onboarding-state.json`, and as plain text in the agent's home (`owner-answers.md`), where its claude reads them later. A restart in the middle goes on with the next question. An onboarding that was begun goes on with the questions it began with, and new questions are for one that was not; one that is done stays done.

## Stopping from Buzz

A message of the owner's, or of a sender they allowed, that is `!cancel` or `/stop` and nothing else, in any channel the agent reads (a direct message or a room it is in), stops the agent, when the message's signature checks under that key (what a relay answers is not believed until it does): `gp stop watch` ends the turn under way with one Escape typed into its claude, and the jobs the turn left running (the same programs `GP_BUSY_PROGRAMS` and `GP_BUSY_SCRIPTS` name) with SIGTERM, and SIGKILL three seconds later where one stays. It answers with a reaction on that message, in the channel it was written in: 🛑 when something was stopped, 👌 when nothing was running. The watch never looks from a time later than its own clock, so a signed message dated ahead (an allowed sender's, say) cannot hide the owner's words. The agent reads the message as it reads any other and answers it in words. `gp stop now` does the same stop at once, for a person with the container. Buzz's own Stop button is not what this reads: it needs the agent type to offer an interrupt, which is the plugin's.

## Which Buzz tools it may use

The agent runs in auto mode with no one to confirm a step, and Buzz's tools that delete, archive, leave or remove something have no gate of their own. For a hosted agent the hook `hosted-guard` (the plugin's, `adapters/buzz/hooks/`) refuses them unless the owner allowed them: `delete`, `mem_rm`, `notes_rm`, `channel_delete`, `channel_archive`, `channel_leave`, `channel_move`, `member_remove`, `solo_worker_archive`, `solo_worker_stop`, and `repo` (a short-lived push credential for a channel's repository). The owner allows them by sending the agent `/allow <tool> ...`, `/allow all`, or `/allow none` to take it back, and `/allow` alone shows the list, in their direct message with the agent: only a message there counts, because the same words in a room may be meant for another agent, and an allow that reaches one agent too many is the unsafe way to be wrong (a stop, which fails the other way, counts anywhere). An `/allow` takes tool names, `all` alone or `none` alone and nothing else: any other word changes nothing and is named in the answer, so `/allow nothing at all` and `/allow delete but never channel_delete` allow nothing. `gp guard watch` keeps the owner's newest `/allow` that is signed by the owner, as it came, in `/data/.gp/guard.json`, and answers it in its thread with the list as it now stands; the hook checks its signature, its kind and its author again on every call, so a file the agent edits, or a message signed by anyone else, allows nothing. Only signed events count (what a relay answers is not believed until it checks), an older message never replaces a newer one, and one dated more than five minutes ahead of the clock is not taken. A Buzz tool on none of the guard's lists is refused as well: the ones a hosted agent has no use for (`agent_create`, `agent_update`, `team_update`, and the `solo_worker_*` tools but the two above that archive or stop one) are off and the owner cannot turn them on, and one a newer Buzz build adds is off until someone has read what it does. A call the hook cannot read is refused too. The hook acts only when `GP_GUARD_FILE` is set, which the entrypoint does for a hosted agent alone: every other agent keeps the operator-set option `buzz_allow_destructive`, and `destructive-deny` stands aside for a hosted one.

What this is not: the agent's claude runs as the same user as the guard and its key is in the volume, so a model set on it could write to the relay without these tools. The guard stops mistakes and instructions planted in what the agent reads, and is not a wall against the agent itself. `gp guard show` prints what is allowed now, for a person with the container.

## Calling the order service

```
gp order call POST /v1/machine/media --body '<json>'
gp order call POST /v1/machine/usage --body-file <file> --json
```

One call, signed with the agent's own key as the config pull is, for a skill that moves media in and out and counts what it delivered. Only those two routes can be called; any other path, method or a query string is refused (`route-refused`) before anything is sent. The body is a JSON object of at most 64 KiB. The answer is printed as `GP_STATUS` and `GP_BODY`, or with `--json` as the body alone; a status that is not 2xx is `GP_ERROR=order-refused` (with `--json`, exit 1 and the body). The key is never printed, and the config route, which carries the machine's other keys, is not one of the two.

## The paid tools for ads

A hosted agent holds no key of the services that charge for what it makes: the order service holds them, makes each call for the machine, and holds the machine to an allowance for the month. The machine signs each call with its own key (NIP-98, as the config pull is: kind 27235, the URL of the call, the method, a random `nonce` so that two calls alike in one second are two events, and the body's sha256) and the order service knows which machine asks. Two commands:

```
gp ads sign <runway|eleven> </v1/... path> [<sha256 of the body>]
gp ads trendtrack
```

`sign` prints one JSON line, `{"url", "authorization"}`: the order service's address for a call of that provider (`/v1/machine/runway` or `/v1/machine/eleven`, with the provider's own path as its one query parameter) and the header that goes with it. A program that makes the call itself, such as a skill's, POSTs the body it hashed to that address with that header (a call with no body gives no hash). It exits 0 when it signed, 2 for a provider that is neither, a path that is not `/v1/` or `/v2/` and a word, or a hash that is not a sha256, and 3 when this volume was not made by an order service. `trendtrack` is Trend Tracker's MCP server for the agent's claude over stdio: each JSON-RPC message goes to `/v1/machine/trendtrack`, signed, and its answer comes back as it is; a message with no id is passed on and never answered. The boot puts it among the user-level MCP servers of Claude Code's own file as `trendtrack`, beside Zernio's, and every other entry stays. A call the order service did not make is one of two sentences and nothing more: `The ads tools aren't available on this machine right now.` (the order service refused, did not answer, or answered with something that is not JSON) or `This machine has used its ads allowance for this month.` (it answered 402). What the order service said, a provider's name or a key is never passed on, and the machine's own key is read for the signature and never printed.

## Commands

```
gp hosted start            what the entrypoint runs first
gp hosted sync             one pull of the config, applied
gp hosted pulse            one look at the agent's work, and the busy or idle report that is due
gp hosted report <status>  online, error, stopping, busy or idle
gp order call POST <path>  one signed call to the media or usage route
gp ads sign <runway|eleven> <path> [<sha256>]   the order service's address for one paid call, and its signature; gp ads trendtrack is Trend Tracker's tools for claude
gp claude signin-buzz      the owner's Claude sign-in over Buzz, until the agent is signed in
gp onboarding next         what to ask the owner first, and gp onboarding answer <id> for what they said
gp stop watch              the owner's !cancel or /stop from Buzz ends the turn and its jobs; gp stop now does it at once
gp guard watch             the owner's /allow from Buzz decides which Buzz tools that delete something the agent may use; gp guard show prints the list
```

Output: `GP_HOSTED=none|ready|booted`, `GP_PACK=none|current|installed`, and on a failure `GP_ERROR=<code>`:  `bad-order-url`, `bad-boot-token`, `bad-boot-file`, `boot-refused`, `boot-failed`, `order-unreachable`, `bad-config`, `relay-private`, `relay-not-tls`, `config-failed`, `pack-refused`, `pack-checksum`, `pack-unreachable`, `not-booted` and `report-failed`; `gp order` adds `route-refused`, `bad-body` and `order-refused`.

## What was and was not run

Run, against a stand-in order service on the machine itself: the boot, the checks above, the senders, the pack and the status. Not run: a real VM with a real order service. A hosted agent still needs a Claude sign-in (`gp claude token`) unless the config carries a token.
