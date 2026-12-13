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

## The system prompt

A box can be given its own persona: `GP_PERSONA_TEMPLATE` names a file (placed by whoever makes the box, so its wording is not this repository's) with `{{name}}` in it, which `gp` fills in with the agent's name at each start. The system prompt is that persona, then this image's workspace layout (`persona/workspace-layout.md`: where the agent's files go and what is on the machine), the owner's shared folders when there are any, the core memory (`persona/core-memory.md`: the home's `CLAUDE.md` is the owner's index, which the agent keeps current) and the Buzz rules (`persona/buzz-rules.md`), written to `GP_PERSONA` and passed by `start` as text. The `buzz-rules` hook finds the rules' sentence in that file and adds nothing. A box with no such persona keeps `persona/agent.md`, and the hook adds the rules.

- The home's `CLAUDE.md` then starts as `# Core Memory`. It replaces the layout copy this image wrote before, while that copy is unedited; an edited file stays as it is.
- The prompt is held to 11,000 bytes: the parts of this image leave a persona 1,500 bytes (`docker/gp/test/prompt.test.mjs` fails otherwise), and `gp` says in its log when a prompt is over. Claude Code 2.1.319 refuses `/fork` and an in-session restart of a session whose persona was passed as a file, and `start` passes a persona over 12,000 bytes that way.
- A persona file that cannot be read, or is empty, is said in the log and the image's own persona is used.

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
- still running work a turn left inside Claude Code after its Stop: a background shell, agent or workflow (`tasks`). Claude Code keeps a record of each session it runs, `~/.claude/sessions/<pid>.json`; its `status` reads `busy` or `shell` while such work runs after the turn, and `idle` once it ends. A record whose process is gone counts for nothing, and neither does one whose status last changed more than six hours ago (`GP_TASKS_MAX_MINUTES`, 360, below the order service's own cap of eight hours);
- waiting for its owner's Claude sign-in (`needs-claude`);
- running a job a turn left behind: a process whose name matches the pattern in `GP_BUSY_PROGRAMS`, or whose first three words match `GP_BUSY_SCRIPTS`. The image's maker sets both patterns (a render, a transcription, a browser); with neither set no job counts.

A `busy` report is repeated every minute while it holds, and one `idle` follows it when it ends. While the agent has work, `online` and `error` are sent as `busy` too, whoever asks (the heartbeat, the report at the agent's start, `gp hosted report`): the service keeps one value, and stops a quiet machine by it, so a beat that came in the middle of a job must not hide the job. `stopping` and `idle` are sent as they are. A report the service did not take is sent again at the next look. `GP_PULSE=busy|idle|quiet` and `GP_BUSY=<why>` say what a look did.

## What it refuses

- **A config whose first sender is not the owner**, whose attestation is not the owner's valid NIP-OA tag for this agent's key, or whose owner is not the one the first boot set: an owner never changes.
- **A relay that resolves to a private, loopback or link-local address** (IPv4 and IPv6, an IPv4 address inside an IPv6 one counting as itself, and the other ranges that are not the public internet's). Every address the name resolves to is checked, and a name that does not resolve is refused. The agent never connects to it, and the refusal is a start that ends in `error`. The check is of the moment it is made, at each start and each pull, and the programs that connect resolve the name again when they do. So the relay must also be reached over TLS (`wss://` or `https://`; a plain `ws://` relay is refused, `relay-not-tls`): a name that changes its answer after the check reaches no server that has no certificate for the relay's own name.
- **A skills pack whose SHA-256 is not the one the config names**, or that is not what a pack is (below). Nothing is written from a pack that is refused, and the pack that was installed stays.

## The managed baseline

A box that has a root helper sets `GP_MANAGED_BASELINE=1`, and its agent keeps the plugin's options in one drop-in of Claude Code's managed settings, `/etc/claude-code/managed-settings.d/10-gp-baseline.json`, which the agent cannot edit. The relay, how the agent's key is read, the owner's keys, the allowlist file and unattended mode, the Buzz tools allowed and the one workspace folder are there once, and so are unattended mode's three settings (`permissions.denyInsteadOfPrompting`, which denies a call that would wait at a permission prompt, `skillOverrides` with the auto-mode setup offer off, and `switchModelsOnFlag`): the user's settings carry no copy, and there is no instance settings file, so `start` passes no `--settings`. That is for a claude of 2.1.319 or later, which has the key: `start` reads `claude --version`, and for an older claude, or one whose version cannot be read, it keeps the permission hook (`GP_UNATTENDED=1` for claude alone) and a settings copy without the key, so a dialog is always denied by one of the two.

- **The agent asks, a root helper installs.** At each start, and after each pull, the agent writes the baseline it wants to `/data/.gp/managed/10-gp-baseline.json` and waits up to 30 seconds (`GP_MANAGED_WAIT_S`) for the helper. The helper (`gp managed install`, run as root by a unit of the box) believes nothing it reads: the candidate must be a regular file of at most 64 KiB, opened with no link followed, and exactly the shape the agent's own setup writes (`checkBaseline`: the six keys, the plugin's own options with the values their rules allow, the two Buzz tools, the workspace folder, the three settings of unattended mode). The file that goes in is the checked object's own text, written to a temporary file in the drop-ins' folder, synced and renamed. A candidate that fails any of it changes nothing, and the file in place stays; one drop-in Claude Code cannot parse would stop it from starting. The helper writes nothing else, and nothing in the agent's own folder, where the agent could put a link for root to follow: the agent sees that the drop-in is in place by reading it, which anyone can.
- **The old copies leave the user's settings.** A box made before the baseline has the plugin's options and the Buzz tools' allow in `~/.claude/settings.json`, where its setup wrote them. Once the baseline in place is the one this run asked for (not while the root helper has not taken it: the agent starts on those copies until then), setup takes out exactly those: every option the baseline may carry and the two Buzz tools' allow, and says so by name, never by value. An option setup never writes, any other allow, another plugin's configuration and every other key stay.
- **The baseline carries no model and no effort.** A managed value wins over the owner's own at every launch, so `gp claude model` and `/model` would stop working. Opus 5.5 at medium stays a default in the user's settings (`claudeDefaults`), set once where the owner set none; the check refuses `model`, `modelSettings` and the other model keys, and a test holds both.
- **A pull that changes the baseline restarts the session,** by the restart path the owner's `/restart` uses, and only when the agent is quiet: a session in a turn, or with work running, is left and the restart is owed (`/data/.gp/managed/restart-owed`) until the next pull finds it quiet. An agent that is not running yet is not restarted.
- **`gp managed show`** says whether the flag is on, what is installed, what is asked for and whether they are the same.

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

- It opens the owner's DM with the agent (with buzz-mcp's own `dm` tool, as the agent), posts the sign-in link there and reads the code the owner pastes back. The code goes to the sign-in that made the link, which alone can use it. A code of an older link is answered with the current link: a link and the verifier that makes its code useful live in one sign-in program, so a new link (a fresh one, or the one a restart makes) replaces the old and a code of any other link is never given to a sign-in. A code that Claude does not take, or a message of the owner's that asks to "sign in to Claude" or says `/login`, gets a fresh link. A link lives 15 minutes, and its words say so: "paste the code it shows you as a reply here, within 15 minutes". Its sign-in program is ended then, and the agent sends a new link at once, saying "That link expired after 15 minutes. Here is a fresh one; paste its code within 15 minutes.", so the owner is never left with a dead link to find out about when a code is refused. A code of the current link, late in its 15 minutes or not, goes to its sign-in. After a restart in the middle of the wait, the new link says why there is one: "I restarted, so the sign-in link I sent before no longer works." Claude Code prints its link as a terminal hyperlink (an escape around it) when its environment says the terminal can show one; the escapes are taken out before the link is read, and a link that is not one clean https address on one of Claude's own hosts (`claude.ai`, `claude.com`, `platform.claude.com`, `console.anthropic.com`: the exact names, with no port and no user information), on the authorize path, with no `state` or one plain `state`, is never posted. Some versions of Claude Code (2.1.337) print a short address with no `state`: a code then has no state to be matched against, so it is given to the current link's sign-in, which refuses a code that is not its own (Claude binds a code to a verifier that stays in the process that made the link), and the owner is told in the words of any code that did not work, with a fresh link on request. When the sign-in program gives no usable link after three tries, the owner is told once, plainly, to ask for help, with a line for whoever helps (how the program ended, the few lines it said, the shape of an address it gave, as counts and yes and no (whether its host is Claude's, whether its path is the authorize path, how many states): never an address or a value), and the agent keeps trying. The same lines go once to the agent's `signin.log`.
- Only the owner's messages in that DM count, and the sign-in reads them for a code and for that request, and for nothing else. A message counts only when its signature checks under the owner's key: what a relay answers is not believed until it does. An owner who writes other words meanwhile gets the link again, at most every five minutes.
- What the owner wrote while the agent waited stays on the relay, and the agent reads it when it starts: the wait makes the channel's cursor as it begins, so that the first catch-up goes back to there. The messages that were the sign-in's (the codes and the requests for a link) are marked as delivered, so that the agent never reads a spent code as its owner's words.
- It ends when the agent is signed in, by this or by any other way, and says so in the DM, in one message that welcomes the owner and gets things moving: "Signed in, and I'm online. Hello! What would you like to start with? (Anything you wrote while you waited is next in line for me.)" What it handled is kept in `/data/.gp/signin.json`, so that a restart answers nothing twice. A relay that does not answer is tried again, and said once in `/data/.gp/signin.log`. Waiting for the owner counts as work (above), so a machine is not stopped while the owner takes their time.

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

The agent does the asking, in its own words. At each start of the agent, until the onboarding is done, a note tells it to begin or go on with `gp onboarding next` (the note comes before an offer of an update). Notes reach the agent as Claude Code's own additional context, added to a prompt by the plugin's `notes` hook (`gp notes take`), and not typed into its terminal; a start with a note due and no first prompt of any kind gets one that says there is a note, so that the agent begins by itself. The answers are kept as the owner's words in `/data/.gp/onboarding-state.json`, and as plain text in the agent's home (`owner-answers.md`), where its claude reads them later. A restart in the middle goes on with the next question. An onboarding that was begun goes on with the questions it began with, and new questions are for one that was not; one that is done stays done.

## Stopping from Buzz

A message of the owner's, or of a sender they allowed, that is `!cancel` or `/stop` and nothing else, in any channel the agent reads (a direct message or a room it is in), stops the agent, when the message's signature checks under that key (what a relay answers is not believed until it does): `gp stop watch` ends the turn under way with one Escape typed into its claude, and the jobs the turn left running (the same programs `GP_BUSY_PROGRAMS` and `GP_BUSY_SCRIPTS` name) with SIGTERM, and SIGKILL three seconds later where one stays. It answers with a reaction on that message, in the channel it was written in: 🛑 when something was stopped, 👌 when nothing was running. The watch never looks from a time later than its own clock, so a signed message dated ahead (an allowed sender's, say) cannot hide the owner's words. The agent reads the message as it reads any other and answers it in words. `gp stop now` does the same stop at once, for a person with the container. **Buzz's own Stop button** reaches a hosted agent through its order service. Buzz shows the button for a hosted agent only when the plugin's agent type has an `interrupt`, and calls it with the conversation; a plugin cannot post a message as its owner, so the plugin asks the order service as the owner (`POST /v1/machines/{pubkey}/interrupt`), which keeps the request. While the agent has work (a turn, a job a turn left behind, a wait for the sign-in), `gp stop watch` asks the order service every few seconds (`POST /v1/machine/stop`, signed with the agent's own key, an empty object for a body), and the one call that takes a request that is not 30 seconds old makes the same stop as `!cancel`: one Escape into its claude and SIGTERM, then SIGKILL, to the jobs. The request is taken once. There is no reaction to put on a message here, and the button needs none: Buzz watches the agent's typing end. The order service says only what the owner's session asked, and the stop ends whatever is under way (a hosted agent has one turn at a time). A volume that was not booted from an order service has none to ask. A service that does not answer is said once in the watch's log and tried again, and the relay's words still stop while it is down, and the button while the relay is.

**The owner's restart.** A message of the owner's alone (not a sender they allowed) that is `!restart` or `/restart` and nothing else, in any channel the agent reads, with a signature that checks under the owner's key, restarts the agent's session in place, for what loads only at a session's start: a claude.ai connector the owner just added, a plugin. `gp stop watch` reads it, a process of its own, so it works when the agent is stuck in a turn. It leaves the next session one first prompt (`/data/.gp/restart-prompt`, which the entrypoint gives to that one start only, beside any start prompt an operator set), ends the agent's session as a new sign-in does, and reacts 🔄 on the message; the agent, started again, answers in that message's thread in one line: that it is back, and its connectors, MCP servers and plugins by name. An agent that is not running yet (it waits for its Claude sign-in) is not restarted, and the reaction is 👌. An agent whose start is under way, with claude's session not up yet, is waited for, for up to 30 seconds, and its session is ended once it is up. `gp stop restart` does the restart at once, for a person with the container, with no message to answer.

A stop ends a turn and its jobs, never the agent: its claude, its channel and its machine keep running, and nothing has to be started again. After a stop, the next message starts the agent again.

## Which Buzz tools it may use

The agent runs in auto mode with no one to confirm a step, and Buzz's tools that delete, archive, leave or remove something have no gate of their own. For a hosted agent the hook `hosted-guard` (the plugin's, `adapters/buzz/hooks/`) refuses them unless the owner allowed them: `delete`, `mem_rm`, `notes_rm`, `channel_delete`, `channel_archive`, `channel_leave`, `channel_move`, `member_remove`, `solo_worker_archive`, `solo_worker_stop`, and `repo` (a short-lived push credential for a channel's repository). The owner allows them by sending the agent `/allow <tool> ...`, `/allow all`, or `/allow none` to take it back, and `/allow` alone shows the list, in their direct message with the agent: only a message there counts, because the same words in a room may be meant for another agent, and an allow that reaches one agent too many is the unsafe way to be wrong (a stop, which fails the other way, counts anywhere). An `/allow` takes tool names, `all` alone or `none` alone and nothing else: any other word changes nothing and is named in the answer, so `/allow nothing at all` and `/allow delete but never channel_delete` allow nothing. `gp guard watch` keeps the owner's newest `/allow` that is signed by the owner, as it came, in `/data/.gp/guard.json`, and answers it in its thread with the list as it now stands; the hook checks its signature, its kind and its author again on every call, so a file the agent edits, or a message signed by anyone else, allows nothing. Only signed events count (what a relay answers is not believed until it checks), an older message never replaces a newer one, and one dated more than five minutes ahead of the clock is not taken. A Buzz tool on none of the guard's lists is refused as well: the ones a hosted agent has no use for (`agent_create`, `agent_update`, `team_update`, and the `solo_worker_*` tools but the two above that archive or stop one) are off and the owner cannot turn them on, and one a newer Buzz build adds is off until someone has read what it does. The Buzz channel's own tools are checked on a list of their own: `task`, `task_list`, `task_open` (it posts a task root and its first reply, as `send` posts), `task_update` (it edits that root, as `edit` does), `status` and `agent_status` pass, and any other channel tool is off. A call the hook cannot read is refused too. The hook acts only when `GP_GUARD_FILE` is set, which the entrypoint does for a hosted agent alone: every other agent may use these tools unless its operator refuses some with the option `buzz_deny_tools`, and `destructive-deny` stands aside for a hosted one.

What this is not: the agent's claude runs as the same user as the guard and its key is in the volume, so a model set on it could write to the relay without these tools. The guard stops mistakes and instructions planted in what the agent reads, and is not a wall against the agent itself. `gp guard show` prints what is allowed now, for a person with the container.

## The agent's name

The name the owner typed when they made the agent is the one it keeps: the order service's config carries it (`name`), the first start writes it into `.gp/config.json` and publishes it as the agent's profile, and a restart or a new box starts under it. A config with no name leaves the name the volume has, and "GHOST" when it has none.

The agent changes its name only on its owner's word, with `gp name set <name> --said <event id>`; `gp name show` prints the name it has. The event id is the id of a Buzz message of the owner's that holds the name, in their direct message with the agent or in a room where it mentions the agent, and the command reads that message from the relay and checks it itself: it is signed under the owner's key, it is a chat message to this agent (the owner's words in a room about something else are not a request to it, as `/allow` is read in the direct message only), it is no more than a day old and not dated ahead of the clock, its text holds the name as it was given, and it has not changed the name before (`.gp/name-said.json` keeps the ids). The agent's own words are never enough, and neither is a message of anyone else's, an allowed sender's included. A name is 1 to 64 characters (code points) on one line, trimmed, with no control character or line separator; the order service holds the same rule. Then, in this order: the order service keeps the name (`POST /v1/machine/name`, signed with the agent's own key, at most ten a day for a machine and a 429 after that), the volume's config takes the name and its slug, and the profile is published. A refusal leaves everything as it was and prints `GP_NAME_REFUSED=<bad-name|not-said|too-old|used|limit|unavailable>` and `GP_ERROR=name-refused`. `GP_NAME_STATE=published` says Buzz shows the new name; `saved` says it is kept and the profile could not be published now, so the next start publishes it. Buzz's own tool for changing an agent (`agent_update`) stays off.

## Calling the order service

```
gp order call POST /v1/machine/media --body '<json>'
gp order call POST /v1/machine/usage --body-file <file> --json
```

One call, signed with the agent's own key as the config pull is, for a skill that moves media in and out and counts what it delivered. Only those two routes can be called; any other path, method or a query string is refused (`route-refused`) before anything is sent. The body is a JSON object of at most 64 KiB. The answer is printed as `GP_STATUS` and `GP_BODY`, or with `--json` as the body alone; a status that is not 2xx is `GP_ERROR=order-refused` (with `--json`, exit 1 and the body). The key is never printed, and the config route, which carries the machine's other keys, is not one of the two.

## The paid tools for ads

A hosted agent holds no key of the services that charge for what it makes: the order service holds them, makes each call for the machine, and holds the machine to an allowance for the month. The machine signs each call with its own key (NIP-98, as the config pull is: kind 27235, the URL of the call, the method, a random `nonce` so that two calls alike in one second are two events, and the body's sha256) and the order service knows which machine asks. Two commands:

```
gp ads sign <runway|eleven|apify> </v1/... path> [<sha256 of the body>]
gp ads trendtrack
```

`sign` prints one JSON line, `{"url", "authorization"}`: the order service's address for a call of that provider (`/v1/machine/runway`, `/v1/machine/eleven` or `/v1/machine/apify`, with the provider's own path as its one query parameter) and the header that goes with it. A program that makes the call itself, such as a skill's, POSTs the body it hashed to that address with that header (a call with no body gives no hash). It exits 0 when it signed, 2 for a provider that is none of the three, a path that is not `/v1/` or `/v2/` and a word, or a hash that is not a sha256, and 3 when this volume was not made by an order service. `trendtrack` is Trend Tracker's MCP server for the agent's claude over stdio: each JSON-RPC message goes to `/v1/machine/trendtrack`, signed, and its answer comes back as it is; a message with no id is passed on and never answered. The boot puts it among the user-level MCP servers of Claude Code's own file as `trendtrack`, beside Zernio's, and every other entry stays. A config that says `"trendtrack": false` is one for a machine with no Trend Tracker: the entry this image wrote is taken out at the next pull, and an entry of that name that is not exactly the one it writes is the owner's and stays. A config with no word on it, or `true` or `null`, keeps the entry, as every config did before. A call the order service did not make is one of two sentences and nothing more: `The ads tools aren't available on this machine right now.` (the order service refused, did not answer, or answered with something that is not JSON) or `This machine has used its ads allowance for this month.` (it answered 402). What the order service said, a provider's name or a key is never passed on, and the machine's own key is read for the signature and never printed.

## The profile tool

`profile_update` (the agent's own about text and picture, `gp profile mcp`) is a user-level MCP server of Claude Code's own file, `gp-profile` unless `GP_PROFILE_SERVER` names another (lower-case letters, digits and dashes, 2 to 40 of them, starting with a letter; a name that is not one is said in the log and the default is used). Claude Code calls the tool `mcp__<server>__profile_update`. At each start the entry is put under that name, and where it is not the default, the entry this image wrote under `gp-profile` before is taken out, so a volume that moves to a named server keeps one tool. An entry of the old name that is not exactly the one this image writes is the owner's and stays.

## The browser

The agent's claude can drive a real Chrome on the machine's own desktop, the window its owner can watch and sign in to a site in once (Instagram, say, which a page fetch cannot read): `gp chrome mcp` runs a browser tools server (chrome-devtools-mcp) against it, over stdio, and the boot puts it among the user-level MCP servers as `chrome`, beside Zernio's, when the image has the server (`GP_CHROME_MCP_JS` names its script). `gp chrome start` starts the Chrome if none answers: one, shared by every conversation, because its profile (`/data/.gp/chrome-profile`, mode 0700, so the sign-ins stay when the machine is stopped and started) would make a second one fail on Chrome's own profile lock, and one start at a time (`/data/.gp/chrome.lock`). It waits for the desktop (90 seconds, or the `GP_CHROME_DISPLAY_WAIT_S` the image sets), which a resumed machine brings up a few seconds after its services, then for the Chrome to answer on `127.0.0.1:9333` of the container's own loopback. The desktop is the one the image's `DISPLAY` and `XAUTHORITY` name, which the machine hands the container. Chrome keeps its own sandbox: it is never started with `--no-sandbox`, because it holds the owner's sign-ins, and the container is given the seccomp profile that sandbox needs. A browser the agent left open is not work, so it does not hold the machine awake. `gp chrome mcp` starts the tools server at once and the Chrome beside it, because Claude Code waits only a limited time for a stdio server's first answer (30 seconds, unless `MCP_TIMEOUT` says more) and does not ask it again: the server attaches to the Chrome when a tool is first used, and again at each next use, so the Chrome, and the desktop it waits for, can come up after the server. A start that fails says why in one line on stderr, the tools server runs anyway (its tools then say the browser is not reachable, and the agent can run `gp chrome start`), and a start still waiting when the server ends ends with it (a Chrome it already started stays). Before it starts a Chrome, a start takes off the profile's lock that Chrome left under another machine name (a machine that wakes under a new one) or that a browser which is gone left, and never the lock of a browser that runs here. With no server installed `gp chrome mcp` exits 3.

## The brand repository

A brand (its profile and settings, the owner's notes, each machine's setup answers, and a record of every media file) is kept in one Buzz git repository, in a private channel that every machine of that brand belongs to. `/data/work/brand` is its working tree, with `profile.md`, `config.json`, `notes/`, `setup/<machine>.md` and `media/<machine>/<raw|edited>/<file>.json` in it. The agent's claude asks its owner, and `gp brand` does the Buzz and git work, so that the agent never holds a git pass and its owner never sees git.

```
gp brand status                                      where the brand stands: none, waiting, connecting or connected, and what was last saved
gp brand name --organization <name>                  a free repository name, ending in a short random part (names are unique on a whole relay)
gp brand name --name <repo>                          a check of a name the owner chose
gp brand create --name <repo> --organization <name>  the first machine of a brand: the private channel, the owner in it as admin, the repository in it
gp brand wait --other <machine>                      a later machine: wait to be added to the first machine's channel
gp brand look [<channel>] [--repo <owner/name>]      the channels with a repository this machine is in, or whose brand one holds
gp brand join <channel> [--repo <owner/name>]        use the brand in that channel
gp brand media <raw|edited> <file> [key=value ...]   the brand's record of one media file
gp brand posted <file> <app> [<link>]                add a post to an edited file's record
gp brand sync                                        one round of saving now
gp brand watch                                       what the entrypoint runs
```

- **The owner decides.** The agent asks for the name and starts `create` only after the owner says yes to that exact name, and `join` only after the owner says the brand in that channel is the same organization's. `create`, `join` and `look <channel>` do what Buzz's `repo` tool does (start a channel's repository, find it, and hold a push credential for it; the tool itself, run by a box's own Buzz tools, answers "Git access needs Buzz Desktop."), so they are held to the same word of the owner's: they refuse (`repo-not-allowed`) before anything is made, unless the owner has sent the agent `/allow repo` in their direct message with it (the previous section).
- **The pass.** Every git command that talks to the relay gets a fresh 60-second pass (NIP-98, kind 27235, the repository's URL and GET, with the owner's NIP-OA tag when there is one) in git's environment: never in an argument, a file, a log or an answer, and no inherited git setting or trace comes along. An error that could carry one is scrubbed. No git setting that comes with a repository is believed: every git command is told `core.symlinks=false`, so a link in a repository that other members write to is checked out as a plain file, and `gp brand look` reads plain files only.
- **Whose repository.** A channel's repository is the one its owners or admins bound to it with a `buzz-channel` tag, or their agents (an announcement that carries its owner's NIP-OA tag, with no condition but its own kind): the tag may be set by anyone, so an announcement by a plain member of the channel binds nothing. `create` announces the repository, protected (no force push, no delete), once the agent or its owner leads the channel and the channel has none, and `join` and `look` take the repository the channel has, or the one `--repo <owner/name>` names when it has several. `gp brand watch` makes a round every minute, and every 15 seconds while a change is unsaved or a repository is being set up. A round commits what changed (with this machine's setup answers, `owner-answers.md`, written to `setup/<machine>.md` first), fetches, merges and pushes. Files over 2 MiB, video and sound, `.env` files and keys stay out of the repository. The other machines' changes are merged in only while the agent is not working (no turn, no job, no sign-in that waits), because a job reads the brand's files as they were when it began; its own changes are saved at once.
- **A clash keeps both versions.** The other machine's version stays in place and this machine's is saved beside it as `<name>.from-<machine>-<time>.<ext>`: no conflict markers in a file the agent reads. A push the relay refuses because another machine pushed first waits for the next round, and nothing is lost, because every save is a commit on this machine first.
- **After a crash.** A stale git lock, a half-done merge or rebase is cleared before anything else, and a brand folder that went missing is set up again from the relay.
- **Joining.** The shared brand replaces this machine's own folder, which stays beside it as `brand.before-repo-<time>` and is never pushed; the machine's own media records go in with it. A machine that is waiting looks every 2 minutes for a channel with a repository that it was added to since it began to wait, and the next note tells the agent once, to look at it and ask its owner.
- **Stuck.** Unsaved changes hold the machine awake for five minutes (the busy report's `brand`), so that a push is not left for days on a machine that sleeps. When changes could not be saved for an hour, the owner is told once, in their direct message, that nothing is lost.
- **Where it keeps its state.** `/data/.gp/brand.json` (which repository, and what this machine waits for), `/data/.gp/brand-sync.json` (what the last round did) and `/data/.gp/brand.lock` (one create or join at a time). The entrypoint starts the watch for a hosted agent alone.

## Commands

```
gp hosted start            what the entrypoint runs first
gp hosted sync             one pull of the config, applied
gp hosted pulse            one look at the agent's work, and the busy or idle report that is due
gp hosted report <status>  online, error, stopping, busy or idle
gp order call POST <path>  one signed call to the media or usage route
gp name show|set <name> --said <id>   the agent's name, which only its owner's own message changes
gp chrome start|mcp        the agent's one shared Chrome on the machine's desktop; gp chrome mcp is the browser tools for claude
gp brand status|name|create|wait|look|join|media|posted|sync|watch   the brand's Buzz git repository, made or joined with the owner's yes and saved by itself
gp ads sign <runway|eleven|apify> <path> [<sha256>]   the order service's address for one paid call, and its signature; gp ads trendtrack is Trend Tracker's tools for claude
gp claude signin-buzz      the owner's Claude sign-in over Buzz, until the agent is signed in
gp onboarding next         what to ask the owner first, and gp onboarding answer <id> for what they said
gp stop watch              the owner's !cancel or /stop from Buzz, or Buzz's own Stop button (taken from the order service while the agent works), ends the turn and its jobs; gp stop now does it at once
gp stop restart            the owner's restart at once; from Buzz, the owner's own !restart or /restart restarts the session in place, and the agent answers with what loaded
gp guard watch             the owner's /allow from Buzz decides which Buzz tools that delete something the agent may use; gp guard show prints the list
```

Output: `GP_HOSTED=none|ready|booted`, `GP_PACK=none|current|installed`, and on a failure `GP_ERROR=<code>`:  `bad-order-url`, `bad-boot-token`, `bad-boot-file`, `boot-refused`, `boot-failed`, `order-unreachable`, `bad-config`, `relay-private`, `relay-not-tls`, `config-failed`, `pack-refused`, `pack-checksum`, `pack-unreachable`, `not-booted` and `report-failed`; `gp order` adds `route-refused`, `bad-body` and `order-refused`, and `gp brand` adds `repo-not-allowed`, `bad-name`, `name-taken`, `no-free-name`, `brand-exists`, `brand-busy`, `channel-failed`, `owner-not-added`, `repo-failed`, `repo-silent`, `repo-unreadable` and `bad-media`.

## What was and was not run

Run, against a stand-in order service on the machine itself: the boot, the checks above, the senders, the pack and the status. Not run: a real VM with a real order service. A hosted agent still needs a Claude sign-in (`gp claude token`) unless the config carries a token.
