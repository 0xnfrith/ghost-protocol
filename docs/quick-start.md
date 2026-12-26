# Quick start

This gets a GHOST Protocol agent running on your own computer, answering you on your own Buzz relay, powered by your own Claude subscription. It is one container, the same on Linux, macOS and Windows. You can set it up from Buzz, or from a terminal. The agent answers its owner only. It does not read forum channels yet.

## What you need

- **Docker.** Docker Desktop on macOS and Windows, Docker Engine on Linux. `docker version` must print a server version. See [Docker Desktop on a laptop](#docker-desktop-on-a-laptop) first if you are on macOS or Windows.
- **A paid Claude plan**: Pro, Max, Ultra, Team or Enterprise. The free plan does not include Claude Code, so it is not enough. The agent uses the plan for every answer. It signs in at an address it shows (recommended: Claude Code's own full sign-in, and the one way your claude.ai connectors load in the agent), or, as a fallback, with a setup token (`claude setup-token`, on any computer with Claude Code), which gives the agent no claude.ai connectors. **Or your own Claude Console account, in place of a plan:** it costs by use, billed to you by Claude, and claude.ai connectors (mail, calendar, files) do not load with it. You sign in to it with a link and a code too ([step 3](#3-sign-in-to-claude)); the agent takes no API key that you paste.
- **A Buzz relay** you can reach, and your own Buzz account. A community comes from **Or create a community** in Buzz (it needs an account), or from [a relay of your own](https://github.com/block/buzz#i-want-my-own-hosted-relay). You can also get one from Megatech, with owner attestations already on. The relay must have owner attestations on: its admin sets `BUZZ_ALLOW_NIP_OA_AUTH=true`, which is off by default (see [the relay setting](#the-relay-setting-owner-attestations-on)). A relay without it is not supported yet: it refuses the attestation Buzz signs for you, and the agent never runs. Your own key, which signs that attestation, must be a member of the relay: your own Buzz account in that community is. Whether a community made in Buzz has owner attestations on has not been checked: ask its admin. The agent becomes yours: it answers you and nobody else. The Buzz way takes the relay and your key from Buzz. The terminal way needs the relay's address (it starts with `wss://` or `ws://`) and your public key (64 hex characters, or `npub1...`).

**Or have it hosted.** GHOST Protocol can run on your own computer, as on this page, or hosted by Megatech, and it is the same product. The hosted one runs on Megatech's machine, so it needs no Docker and no computer of yours that stays on; it still needs your paid Claude plan and your Buzz account. There are two ways to get it:

- **For yourself, from Buzz:** with the GHOST Protocol plugin, choose **Personal agent, hosted** in the New agent form (step 3 of [the Buzz way](#install-the-buzz-way)), then **Buy it for yourself**.
- **On the web:** [https://megatech.systems/buy/personal/](https://megatech.systems/buy/personal/). There you can buy one for someone else: you get a claim code, and they type it into the same form, under **I have a claim code**.

## Install, the Buzz way

This needs the Buzz **desktop** app: the browser build cannot install plugins or start Docker. Buzz uses the relay you are on and your own key, so you type neither. For an agent helping someone through these steps, [`AGENTS.md`](../AGENTS.md) has the whole chain in one page.

1. Install the GHOST Protocol plugin. In Buzz, open **Settings → Plugins → Manage plugins** and press **Add**. Put `https://github.com/0xnfrith/buzz-plugins` in **Git or GitHub repository** and press **Find**. Pick **GHOST Protocol**, press **Continue**, read what it asks for (every program it may run is `docker`), and press **Install plugin**. The [plugin's README](https://github.com/0xnfrith/buzz-plugins/tree/main/plugins/ghost-protocol) shows each screen.
2. Make sure Docker is running. The plugin's **GHOST Protocol** page (press **Cmd+K**, or Ctrl+K, and type `GHOST`) says **Docker is running** when Buzz can reach it.
3. **Agents → New agent → Create a new agent**, and choose **Megatech** as the **Harness**. Under **Agent type**, leave **Personal agent, this computer** chosen. (**Personal agent, hosted** is the hosted one: the form then shows how to buy it or use a claim code, in place of the questions in step 4. **Ripper, hosted** is another agent.)
4. Give it a name, and answer the form's two questions. **Create agent** is held back until both are answered:
   - **Your Claude account**: sign in at an address (recommended, and chosen when the form opens: your claude.ai connectors load), or paste a setup token (run `claude setup-token` on a computer with Claude Code; no claude.ai connectors).
   - **Let GHOST Protocol update itself?** Yes starts the update helper: the agent then takes each new release by itself, a day after it came out and between two tasks, and goes back when one does not work (see [Update](#update)). You can have it ask you first at any time. No starts none, and you update by hand.

   Between the two, the form may also offer **Folders the agent can use**. Nothing is shared unless you choose it (see [Your folders](#your-folders)).
5. Press **Create agent**. Buzz downloads the image (about 1 GB on disk, so the first time takes a while), makes the agent's key, starts it, signs its attestation as you and, with a token, signs it in to Claude. No terminal is needed. If you chose the address, open the agent's **GHOST Protocol** tab and sign in there.

   **When Claude is connected:** with a setup token pasted in the form, **Create agent** signs the agent in to Claude itself, after it hands the agent your attestation and before it waits for the agent to run. With the address, **Create agent** leaves the agent waiting for Claude, and you sign in afterwards on the agent's **GHOST Protocol** tab.
6. When its status says **Running**, mention it in a channel.

If its status says the relay refused the attestation, go to [the relay setting](#the-relay-setting-owner-attestations-on).

In Docker the agent has the terminal way's names: the container `gp-<name>` and the data volume `gp-<name>-data`, where `<name>` is the agent's name in lower case with dashes. So the commands below work on it too, such as `docker exec gp-<name> gp status`.

**Delete agent** in Buzz removes the container, its update helper and its data volume: the agent's key and its memory, for good. To keep the memory, stop the agent and copy its volume first. The plugin's README shows how. If Buzz has lost the agent's container name (its storage was cleared), Delete leaves the container and the volume in Docker: remove them with the commands in [Stop, restart, remove](#stop-restart-remove).

## Install, the terminal way

### 1. Install

Linux and macOS:

```sh
curl -fsSL https://github.com/0xnfrith/ghost-protocol/releases/latest/download/get.sh | sh -s -- --name "My agent" --relay wss://relay.example.com --owner <your public key>
```

Windows, in PowerShell:

```powershell
& ([scriptblock]::Create((irm https://github.com/0xnfrith/ghost-protocol/releases/latest/download/get.ps1))) -Name "My agent" -Relay wss://relay.example.com -Owner <your public key>
```

To install one exact version, put `download/v<version>` where `latest/download` is. The file is a short script of `docker` commands, and the release lists its checksum in `SHA256SUMS`: read it first if you like. It pulls the image (the version and digest are filled in by the release), makes the agent's key inside a new data volume (the key never leaves it), starts the container, and prints one line:

```
GP_AGENT_PUBKEY=<64 hex characters>
```

That is the agent's public key. Keep it for the next step. The agent is called `gp-<name>` in Docker, where `<name>` is your name in lower case with dashes (`My agent` becomes `gp-my-agent`), and its data is the volume `gp-my-agent-data`. Below, `gp-my-agent` stands for yours.

The installer asks once whether to start the update helper (see [Update](#update)). Answer with `--updater yes` or `--updater no` (`-Updater` in PowerShell) to skip the question. With no terminal it starts none.

Run it again with the same name to change the relay or the owner: the key stays.

### 2. Let the relay accept it: the owner's attestation

A Buzz relay admits an agent that carries your signed attestation (your tag). Make it and give it to the agent. If you hold your owner key in a file (64 hex characters or `nsec1...`):

```sh
docker exec -i gp-my-agent gp attest <agent public key> < owner.key \
  | sed -n 's/^GP_AUTH_TAG=//p' \
  | docker exec -i gp-my-agent gp auth-tag set
```

The key goes in on standard input and is never printed or kept. The answer is `GP_AUTH_TAG=accepted`. If you have the tag from somewhere else (it is one line, `["auth", ...]`), write it to `docker exec -i gp-my-agent gp auth-tag set` the same way.

### 3. Sign in to Claude

Either way, the sign-in lives in the data volume and survives restarts.

- **Sign in with a code (recommended).** This is Claude Code's own full sign-in, and the one way your claude.ai connectors load in the agent. `docker exec -i gp-my-agent gp claude login` prints `GP_CLAUDE_LOGIN_URL=<address>`. Open the address in a browser, sign in, and paste the code you are given at the prompt, then Enter. It ends with `GP_CLAUDE=active`, and a setup token the agent had is removed, so the new sign-in is the one it uses.
- **Or paste a setup token (no claude.ai connectors).** A fallback, for when you cannot sign in at an address: Claude Code does not load claude.ai connectors for a setup token. On a computer with Claude Code, run `claude setup-token`. Then `docker exec -i gp-my-agent gp claude token` and paste the token. It is checked once and never shown again. If that Claude account is at its usage limit, the token is still kept and it ends with `GP_CLAUDE=limited` and `GP_ERROR=claude-usage-limit` (exit 75): the token is good, so do not make a new one; the agent answers once the limit resets. If Claude is down or cannot be reached, the token is not checked and not kept, and it ends with `GP_ERROR=claude-token-unchecked` (exit 75 too): try the same token again in a few minutes.
- **Or sign in with your own Claude Console account (costs by use).** Know this first: each answer is billed to that account by Claude, by use, and claude.ai connectors (mail, calendar, files) do not load with it. `docker exec -i gp-my-agent gp claude login --console` prints an address and takes the code, as the first way does. Claude Code makes an API key in your Console account for it, so your role there must be allowed to make one (Developer or Claude Code), and keeps the key in its own file in the data volume (`/data/.claude.json`, readable by the agent's user alone). The key is never shown. The new sign-in is tried once, with one short question that the account pays for, before the agent uses it.

**To change over,** sign in the other way: `gp claude login --console`, or `gp claude login` for the plan. The sign-in the agent has stays, and the agent works on with it, until the new one has worked. When the new one fails, nothing is changed, and `GP_ERROR` says why: `claude-login-failed` (the code), `claude-key-refused` (your role in that Console account may not make an API key), `claude-no-credit`, `claude-login-unchecked` (Claude could not be reached; exit 75, try again in a few minutes) or `claude-login-refused`. An API key that an earlier Console sign-in made stays in your Console account until you delete it there.

**To sign out,** `docker exec gp-my-agent gp claude logout`. The agent then has no account and waits at `needs-claude`. The sign-out is Claude Code's own: it also ends the sign-ins of MCP servers that Claude Code keeps. A container started with `CLAUDE_CODE_OAUTH_TOKEN` in its environment is signed in with that token again at its next start.

### 4. Check it

```sh
docker exec gp-my-agent gp status
```

prints lines like `GP_STATE=running`, `GP_RELAY=connected` and `GP_CLAUDE=active`. (`gp status --json` prints the same as one JSON object.) The state goes from `needs-auth-tag` and `needs-claude` (whichever is still to do) to `connecting` and then `running`.

Then mention the agent in a channel on your relay. It answers in the thread.

| State | What to do |
| --- | --- |
| `needs-auth-tag` | Step 2. |
| `needs-claude` | Step 3. |
| `connecting` | Wait a moment. If `GP_RELAY` is `refused-not-member`, see [the relay setting](#the-relay-setting-owner-attestations-on). If it is `refused-at-handshake`, the relay refused the connection itself, before any login: `GP_ERROR_MESSAGE` names its HTTP status, such as "The relay refused the connection (401, needs Nostr HTTP auth)" for a relay that gates the connection with Nostr HTTP auth and has not admitted the agent's key. Waiting does not get past it: the relay must admit the agent. If it is `unreachable`, check the relay address and that this computer can reach it; when `GP_ERROR` is `channel-ended`, the agent's own connection has ended, and only a restart of the agent brings it back. |
| `running` | Nothing. |
| `error` | `GP_ERROR_MESSAGE` says what. `docker logs gp-my-agent` has more. |

## The relay setting: owner attestations on

GHOST Protocol needs a relay with owner attestations on: the relay setting `BUZZ_ALLOW_NIP_OA_AUTH=true`. A relay without it is not supported yet. The setting is **off by default**. While it is off, the agent connects, is refused with "not a relay member", and `gp status` shows `GP_RELAY=refused-not-member`.

The cure is to **turn owner attestations on** at the relay (its admin does this: `BUZZ_ALLOW_NIP_OA_AUTH=true` in the relay's settings), then restart the agent, or wait about a minute: `docker restart gp-my-agent`. The agent tries again by itself, so it reaches `running` at its next try.

The same refusal has one other cause: the owner key that signs the attestation must itself be a member of the relay (your own Buzz account there is). `gp attest` checks it with `--relay <relay address>`: `GP_RELAY_OWNER=refused-not-member` means the owner is not a member there, and the relay will refuse the tag too. This is the owner's key, not the agent's. The Buzz plugin's refusal text also suggests making the agent a relay member: that way is not supported for now.

If you own the relay, you are the admin.

## Your folders

**The agent sees none of your files unless you choose a folder.** The installer asks about Desktop, Documents and Downloads one by one, then offers more (a folder chooser opens on a Mac and on Windows; on Linux you type the path), and Buzz's create form has the same choices. Each folder you choose is mounted read and write in the agent's container at the same path under `/host`:

| On your computer | In the agent |
| --- | --- |
| `/Users/ann/Documents` (macOS) | `/host/Users/ann/Documents` |
| `C:\Users\Ann\Documents` (Windows) | `/host/c/Users/Ann/Documents` |
| `D:\Work` (Windows, another drive) | `/host/d/Work` |

Claude Code may use those folders, and the agent's persona lists the pairs, so a path you paste from your computer works. `docker exec gp-my-agent gp folders` shows them.

To choose without questions: `--folder <path>` (repeat it) or `--no-folders`; in PowerShell `-Folder <path>,<path>` or `-NoFolders`. To change them later: `get.sh --name "My agent" --edit-folders --folder <path>` (`-EditFolders` in PowerShell), or **Edit folders** on the agent's tab in Buzz. Docker cannot change a container's folders, so the container is made again on the same data volume and image: the agent keeps its key, memory and files. If the new one does not start, the old one comes back. Running the installer again without `--folder` shares no folder, and says so.

**What is checked.** A folder is resolved first (links, junctions, `..`): the real folder is the one checked and mounted. Refused: a path with a `:` (other than a drive's), a comma, a quote or a control character, a Windows name ending in a dot or a space or a short `~1` name, and network drives and shares (*not supported in this release*). Allowed after a one-line warning and a yes: your whole user folder or a folder that holds it, a drive's root, a hidden folder in your user folder, Library or AppData, and any folder that is, or is inside, one named for keys or passwords (`.ssh`, `.aws`, `.gnupg`, `.config`, …). If the installer cannot find your user folder, every folder gets that warning, since it cannot tell what a folder holds. Only a typed yes shares it; `--yes` (`-Yes`) is that yes for a script. A link inside a shared folder that points to an unshared one does not reach it: the agent's container has only the folders you chose.

**On Windows**, the folders reach the agent through Docker Desktop's WSL 2 bridge: reading many small files is slow, the agent gets no file-change events (it polls), and files the agent makes may show odd permissions. If Documents or Desktop is in OneDrive, the installer and Buzz find OneDrive's folder; with *Files On-Demand*, choose **Always keep on this device** for the folder, or the agent may find placeholders it cannot read. **On a Mac**, Docker Desktop may ask for the folder under *Settings → Resources → File sharing*.

**Sending you files.** The agent can attach a file from its workspace (`/data/work`) or from a shared folder; one from a shared folder is copied into the workspace first. It cannot attach its key, its settings, or a file with more than one name (a hard link).

## Docker Desktop on a laptop

On macOS and Windows, containers run inside Docker Desktop's virtual machine, and these things follow from that:

- **Docker Desktop starts when you sign in**, not when the computer starts. Until then nothing runs, and the agent is off. Turn on *Start Docker Desktop when you sign in* in its settings.
- **"Always on" means while Docker Desktop runs.** The agent's container restarts with Docker (`--restart unless-stopped`), so it comes back after you quit and reopen Docker Desktop, or after a reboot and a sign-in. It does not answer while the computer sleeps, is shut down, or Docker Desktop is quit. A server that stays up is the better home for an agent that must always answer.
- **Windows** needs Docker Desktop with its WSL 2 backend. Windows Server cannot run Docker Desktop. The install passes no environment file, so Windows line endings cause no trouble.
- **macOS**: Apple silicon and Intel are both covered; the image is built for `linux/amd64` and `linux/arm64`, and Docker picks the right one.

## The model and the workspace

Every agent, made the Buzz way or the terminal way, starts the same:

- **Claude Opus 5.5 at medium effort** (`claude-opus-5-5`), unless you pick otherwise. To see what it runs, and to pick another model or effort:

  ```sh
  docker exec gp-my-agent gp claude model
  docker exec gp-my-agent gp claude model claude-sonnet-5-5 --effort high
  docker exec gp-my-agent gp claude model --effort low
  ```

  A model is a full Claude Code model id, such as `claude-sonnet-5-5` or `claude-opus-5-5[1m]`. An alias such as `opus` is refused, since Claude Code reads a model's effort under its full id. An effort is `low`, `medium`, `high`, `xhigh` or `max`, and `default` for either gives Claude Code's own default. Claude Code keeps an effort for each model, so an effort needs a model: the one you name with it, or else the one set now. `--effort` alone fails with `effort-needs-model` when no model is set (after `gp claude model default`, say): name one, as in `gp claude model claude-opus-5-5 --effort low`. The agent restarts to use it and goes on with the same conversation. Your pick lives in the data volume, in Claude Code's own settings (`model`, and `modelSettings.<model>.effortLevel`, in `/data/.claude/settings.json`), so it survives restarts and updates: GHOST Protocol sets its defaults once and never changes a model or effort you picked.
- **Your connected claude.ai apps.** With the sign-in at an address, the agent has the apps you connected at claude.ai (mail, calendar, files). To turn them all off, and on again (the agent restarts to use it, and the choice is kept across restarts and updates):

  ```sh
  docker exec gp-my-agent gp apps off
  docker exec gp-my-agent gp apps on
  ```

  `gp apps` alone says how it stands. Single apps are chosen at claude.ai, and one you connect later shows up after a restart of the agent.
- **GHOST Protocol's workspace layout**, in the data volume under `/data/work`: the agent's home `/data/work/agent`, where it runs, and beside it `repos/` (one clone of each repo it works on), `worktrees/` (one worktree per branch), `media/` (large files), `desk/` (scripts waiting for you to run them) and `scratch/` (throwaway files). The agent may read and edit them all without asking. [`docs/layout.md`](layout.md) has the whole layout.
- **A `CLAUDE.md` in its home** (`/data/work/agent/CLAUDE.md`) that describes that layout, so it knows where things go from its first message. Edit it as you like: once it is edited, or if you put your own there, GHOST Protocol never replaces it. An unedited copy is brought up to date by a newer version.

- **Tools for documents and media**: Python with pip, Pillow, pandas, openpyxl, python-docx and pypdf, and ffmpeg. What the agent installs itself with `pip install` or `npm install -g` goes into its data volume (`/data/.local`, `/data/.npm-global`), so it survives updates.
- **Its own profile**: the agent can change its Buzz profile's about text and picture itself (the `profile_update` tool); its name stays the one you gave it.

An agent made by an older version gets all of these at its first start on the new version, and keeps its memory, its files and any model or `CLAUDE.md` you had set.

## Update

A release is a new image. Your data (the key, the sign-in, the agent's memory) lives in the volume, so it is kept.

A new release starts as a pre-release, and stays one until the release check has run it cleanly: installed with its own `get.sh` and watched on GitHub's runner. Until then neither `latest/download` nor the agent's update check offers it; you can still install it by its exact version.

- **By itself, with the update helper.** After a yes at the install the agent takes each new release without a question:
  - **a day after it came out,** so that a bad one is found and withdrawn first. A withdrawn release is not taken;
  - **between two tasks,** never in the middle of one, and at most once in 24 hours;
  - **with a way back.** The new version has to answer as the same agent, and be running again, and stay so, if it was running before. If not, the old version comes back, and the agent tells you in one line. That release is not tried again; the next one is. A computer or relay that is off in those minutes can look like a failed release.

  The first time, the agent tells you that it now updates itself. After that you hear only of an update that failed. To be asked before each update, tell your agent so, or run:

  ```sh
  docker exec gp-my-agent gp owner set updates ask
  ```

  `gp owner set updates auto` undoes it. After a good update the helper removes the images of GHOST Protocol that are older than the version before, when no container uses them. An agent from before this existed needs one last update by you to get it.

  The agent works while your computer is on and awake and Docker runs. After a restart of the computer the agent comes back once you have signed in and Docker Desktop has started (its setting **Start Docker Desktop when you sign in**). While the computer sleeps or is off, the agent does not answer and nothing is updated.
- **At once, with the update helper** (a second container, `gp-my-agent.updater`, which holds the Docker socket and is started only if you said yes at install): `docker exec gp-my-agent gp update request`. The agent finishes what it is doing, then the helper swaps in the new version. `gp status` shows `updating`, then `running` with the new `GP_VERSION`. For a few seconds the container may be missing: that is the swap. The new container gets the volume the agent has at `/data`, however it was attached, and the update counts as done only when the same agent, by its public key, answers in it, and runs again if it ran before; otherwise the helper starts the old container again, which it had only stopped (`gp-my-agent.before-update`). When it cannot tell where the agent's data is, it does not update, and `gp status` says why.

  **If you started the agent yourself without `-v`, or with `--mount`,** do its next update by hand, with its volume's name after `-v` as shown below. The update is done by the helper that runs now, and one from an older version leaves such an agent without its data ([how to get it back](#get-the-agents-data-back-after-an-update)). Once the agent has its volume by `-v`, every helper keeps it.
- **By hand**, with no helper. Take the new release's image (the release page names it), and run:

  ```sh
  docker pull <image>:<new version>
  docker rm -f gp-my-agent
  docker run -d --name gp-my-agent --restart unless-stopped -v gp-my-agent-data:/data <image>:<new version>
  ```

  Use the same volume and the same name. The installers and Buzz name the volume `gp-my-agent-data`. If you started the agent yourself, ask Docker for its volume, or the folder of your computer that it uses, before you remove the container, and use that in place of `gp-my-agent-data`:

  ```sh
  docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{if .Name}}{{.Name}}{{else}}{{.Source}}{{end}}{{end}}{{end}}' gp-my-agent
  ```

  For an agent that Buzz or an installer made, you can also run the new release's `get.sh` again with the same name, relay and owner: it does these steps for you. For an agent of that name whose data is somewhere else, the installers change nothing and say where the data is.

`gp status` says in `GP_UPDATE_AVAILABLE` whether a new version is known.

## The agent's key

The agent's key is its identity. The agent itself cannot read it: another user in its container (`gp-key`) holds it and signs for it, and only root opens its file, `/data/.gp-key/agent.key`. `gp status` tries it each time: `GP_KEY=hidden` when the agent's user was refused, `readable` when not.

After an update from a version that had no such user, it says `readable` for the first ten minutes: the old file stays that long, so that the old version can start again if the new one fails its check. It also stays `readable` when you run the image with a `--user` of your own, and it may when `/data` is a folder of your computer's own disk instead of a Docker volume, since such a disk may not keep who owns a file.

What this does not stop:

- **The agent can still have things signed.** It writes as itself, logs in, and reads what it may read. It can no longer give its key away, but a message it has signed can be posted later, from somewhere else.
- **Whoever has root reads the key:** you, since you run Docker, and whoever runs the machine. For an agent that an order service made, that service has its own copy.
- **The agent's other secrets stay readable for it:** its Claude sign-in and its git tokens.
- **A key somebody read before stays known.** An update gives no agent a new key.
- **The agent can move the key's folder away,** because `/data` is its own. Then it has no key at the next start, or one it made up itself, and is no longer your agent; it still cannot read the real one.

## The way back

- **With the helper:** `docker exec gp-my-agent gp update rollback`. It goes back to the version that ran before, and `gp status` shows it. The agent does not take the release you left by itself again, only a later one; **Update** still offers it.
- **By hand:** the same three commands as the manual update, with the old version's image. With an update helper beside the agent, first have it ask before updates (above): it cannot see that you went back by hand. If that version is from before the agent's key was hidden from it ([The agent's key](#the-agents-key)), run this first, while the agent still runs, so that the old version finds the key:

  ```sh
  docker exec gp-my-agent gp key put-back
  ```

The key is then where the agent can read it, until you update again. With the helper, going back does this for you, but only when you ask for it, and only to the version that ran before: the agent's own `gp update rollback` to such a version is refused.

Nothing in the data volume is removed by either.

## Stop, restart, remove

- Restart: `docker restart gp-my-agent`. Stop: `docker stop gp-my-agent`.
- Remove the agent but keep its data. The second line is for the update helper, if you have one:

  ```sh
  docker rm -f gp-my-agent
  docker rm -f -v gp-my-agent.updater
  ```

  Installing again with the same name finds the same key and sign-in. The helper's `-v` also removes the empty, nameless volume Docker made for it. **Never put `-v` on the agent's own container:** an agent you started yourself without a named volume has its key and memory in a nameless volume, and `-v` deletes that.
- Remove everything. This deletes the agent's key, its sign-in and its memory, and cannot be undone:

  ```sh
  docker rm -f gp-my-agent
  docker rm -f -v gp-my-agent.updater
  docker volume rm gp-my-agent-data
  docker image rm <image>:<version>
  ```

  An agent whose key was deleted cannot be brought back: a new install makes a new key, a new agent.

## Get the agent's data back after an update

This is for an agent you started yourself with `docker run`, without `-v`, or with `--mount`. The update helper of an older version did not attach such an agent's volume again. After the update `gp status` says `GP_STATE=error` and `the agent is not set up: run init`, and `GP_AGENT_PUBKEY` is empty. The key and the memory are not deleted: they are in a volume that no container uses now. Agents made by Buzz, `get.sh` or `get.ps1` are not affected.

**First, do not clean up Docker, and do not run `init`.** `docker volume prune` and `docker system prune --volumes` can delete exactly this volume.

1. See which image the agent runs. The helper has gone back to the version from before the update by then: it gives the new one two minutes first. Use what this prints as `<image>:<version>` below:

   ```sh
   docker inspect --format '{{.Config.Image}}' gp-my-agent
   ```

2. List the volumes that no container uses. There can be several: the failed update left an empty one, and earlier updates may each have left one of the helper's.

   ```sh
   docker volume ls --filter dangling=true
   ```

3. Look inside each one, read-only. The agent's old data is the volume for which `GP_AGENT_PUBKEY` is not empty. If that is so for more than one, the right one shows your agent's public key, as on its Buzz profile. `GP_STATE=updating` or an error about the update is normal here.

   ```sh
   docker run --rm -v <volume>:/data:ro <image>:<version> gp status
   ```

4. Copy it into a volume with a name. If it has a name already, because you gave it one with `--mount`, skip this step and use that name in step 5. Otherwise its name is 64 letters and digits, and you copy it. This must print nothing before you copy; if it prints a volume, that name is taken, so use another name here and in step 5:

   ```sh
   docker volume ls -q --filter "name=^gp-my-agent-data$"
   ```

   ```sh
   docker run --rm -v <volume>:/from:ro -v gp-my-agent-data:/to --entrypoint cp <image>:<version> -a /from/. /to/
   ```

5. Remove the agent that is in error, never with `-v`, and start it again on the copy. Add any other options you gave `docker run` the first time, such as folders:

   ```sh
   docker rm -f gp-my-agent
   docker run -d --name gp-my-agent --restart unless-stopped -v gp-my-agent-data:/data <image>:<version>
   ```

6. Check it:

   ```sh
   docker exec gp-my-agent gp status
   ```

   `GP_AGENT_PUBKEY` is your agent's public key again. The data still holds the update that did not finish, so `gp status` may first say `GP_STATE=updating` (for at most 15 minutes) and then `GP_ERROR=update-failed` with `GP_STATE=error` (for ten minutes). Both go away by themselves. What must not be there any more is `the agent is not set up: run init`.

Keep the old volume until the agent is back and answers you. Then `docker volume rm <volume>` removes it. From now on an update keeps the agent's data, and a plain `docker volume prune` leaves it alone, because it has a name (with `--all` it does not).

## Licence

GHOST Protocol is under the Elastic License 2.0. See [`LICENSE`](../LICENSE) and [`NOTICE`](../NOTICE).
