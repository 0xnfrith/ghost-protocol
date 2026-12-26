// The data volume's layout. Everything an agent keeps lives in /data, its HOME:
//   .gp/agent.key          the agent's relay secret key (0600; never printed). In the image, root takes it
//                          from there and keeps it where node cannot read it: .gp-key/agent.key
//                          (docker/keeper/gp-keeper), beside its note of the versions that ran
//   .gp/config.json        name, slug, relay_url, owner: what init was given
//   .gp/auth-tag           the owner's NIP-OA tag, one line of JSON (public)
//   .gp/claude-token       a Claude setup token, when signed in with one (0600)
//   .gp/persona.md         the persona, made from the image's persona/agent.md
//   .gp/agent-state        what the entrypoint is doing: needs-claude, starting, running, error
//   .gp/buzz/              the Buzz channel's state and log (BUZZ_STATE_DIR)
//   .gp/relay-check.json   gp status's own relay login, at most once a minute
//   .gp/update-available.json  {version}: a newer version is out (gp update offer)
//   .gp/release-first.json     {<repo>:<version>: digest}: the first image seen of each release (releases.mjs)
//   .gp/update-request.json    {action, from, to, at}: an update or way back asked for
//   .gp/update-state.json      {state: updating, action, from, to, at}: under way
//   .gp/previous-version       the version before the last update (the way back)
//   .gp/updater-seen           when the update helper last polled (ISO time)
//   .gp/handoff.json           how the last update or way back went, for the agent
//   .gp/update-asked.json      the versions the agent was asked about (once each)
//   .gp/update-auto.json       {last, floor, told, look}: what the agent knows of the updates it takes by itself (autoupdate.mjs)
//   .gp/profile.json           the agent's profile the relay last took (gp profile)
//   .gp/claude-defaults.json   the Claude Code settings the image set once (model, effort), and those it found set or the owner picked
//   .gp/claude-md.json         the sha256 of the CLAUDE.md the image last wrote in the home
//   .gp/allowlist.json     the senders besides the owner, which the adapter reads again when it changes (gp allow, allow.mjs)
//   .gp/others.json        {on, people, open, rev, available, reason?, imported, at}: whether other people may talk to a hosted agent, as the order service last said it (gp hosted others, others.mjs)
//   .gp/others-owed.json   {changes}: what the owner took away and the order service has not taken yet
//   .gp/others-turn.json, others-heard.json, others-seen.json, others-told.json   who began the work under way, the other people's messages given to the agent, the connectors it has called, and when its
//                          owner was told what the switch means (adapters/buzz/src/starter.mjs, senders-tool.mjs)
//   .gp/hosted.json        {order_url, agent_pubkey, booted_at, storage, tools_url}: the agent was made by an order service (gp hosted, hosted.mjs)
//   .gp/instructions.json  {text, signed_at}: what the owner wants of the agent, in their own signed word, as the order service's config last gave it (instructions.mjs)
//   .gp/restart-owed       new instructions came while the agent had work: its session starts again when it is quiet (hosted.mjs)
//   .gp/server-tools.json  {url, agent, tools, resources, skills}: the server's own tools as it last listed them for this agent (servertools.mjs)
//   .gp/pack.json          {name, sha256, skills, installed_at}: the skills pack that is installed (pack.mjs)
//   .gp/pulse.json         {status, at}: the last busy or idle the order service took (gp hosted pulse, pulse.mjs)
//   .gp/waking-gifs.json   {relay, there}: the waking gifs found or put on the agent's relay (gp hosted gifs, wakinggifs.mjs)
//   .gp/onboarding.json    the owner's onboarding questions as the order service's config gave them (gp onboarding, onboarding.mjs)
//   .gp/onboarding-state.json  the onboarding that was begun: its questions, the owner's answers, and when it was done
//   .gp/backup-running.json  {pid, start, at, look?}: the one backup run at a time (gp backup run); while it makes a backup it keeps the pulse busy, so that the box is not stopped in the middle of it (backupstate.mjs)
//   .gp/backup-state.json  the last good backup: {date, week, fingerprint, sha256, size, objects, reported, first?, left_out} (backuprun.mjs)
//   .gp/backup-failed.json  {step, count, since, at}: the failed runs in a row, gone after a good one; the next run waits longer after each
//   .gp/backup-out/        a run's pack while it is sent; what a killed run left there goes at the next start and at the next run
//   .gp/restore.json       {run, nonce, moved?}: a restore of this agent onto this new box, from its boot answer (restore.mjs); gone when the run is done. While it is there, no backup is made
//   .gp/restore-failed.json  {run, step, path?, at, over?}: a restore that did not finish, where it stopped and the folder it could not write; `over` when the order service ended the run. While it is there, no backup is made
//   .gp/restore-in/        a restore's download, its unpacked files and the files they replaced, until the run ends
//   .gp/restore-identity   the box's one-time age identity for that run (0600; never printed), gone with it
//   .gp/backup.json        {recipient}: the age public key backups are encrypted to, when the order service names one; none means no backups (hosted.mjs, backup.mjs)
//   .gp/zernio-key         the key of the machine's own Zernio profile, when the order service gave one (0600; hosted.mjs, never printed)
//   .gp/stop.json          {since, handled}: what gp stop watch has stopped for, so that a restart answers nothing twice (stop.mjs)
//   .gp/signin.json        {since, handled, linked, quiet, way, sorting}: what the owner's Claude sign-in over Buzz has handled (gp claude signin-buzz, signin.mjs); gone once the agent is signed in
//   .gp/signed-in          a hosted agent has had a Claude sign-in: a wait for one is then for a new one (the entrypoint writes it, signin.mjs reads it)
//   .gp/signin-change.json {way, at}: the owner asked to change the Claude account of a running agent (`/login console`, stop.mjs): the entrypoint asks for the new sign-in, and the old one stays until it has worked
//   .gp/signin-beside.*    a folder in which a new sign-in is made and tried while the old one stays (gp claude login, claude.mjs); gone when that ends
//   .gp/name-said.json    {ids}: the owner's messages that have changed the agent's name, so that a message changes it once (gp name, name.mjs)
//   .gp/guard.json        {event}: the owner's newest signed `/allow`, which the hook that guards the Buzz tools checks on every call (gp guard, guard.mjs)
//   .gp/guard-state.json  {since, read, handled, apps_at}: how far gp guard watch has read, what it has handled, and when the last `/apps` it took was written, so that a restart answers nothing twice (guard.mjs)
//   .gp/managed/          the managed baseline the agent asks for (10-gp-baseline.json), on a box that has one (gp managed, managed.mjs), and the owner's model and effort (90-client.json)
//   .gp/rules.json        {files: {name: sha256}}: the rules files GHOST Protocol last wrote in ~/.claude/rules, each named ghost-protocol-*.md (rules.mjs)
//   .gp/owner.json        what the owner decided about their agent: the decisions they keep, how they read, id patterns (gp owner, owner.mjs)
//   .gp/owner.last.json   the copy of the last good one, which a broken entry's value comes from; .gp/owner.broken-<time>.json is a broken file that gp owner repair replaced
//   .gp/owner.json.lock   held for the moment of a change, so that two changes wait for each other
//   .gp/owner-told.json   {told}: the entries that are not in force and that the owner was told of (ownerNote, owner.mjs)
//   .gp/owner-options.json  {names}: an earlier release's record of the plugin options it wrote from the owner's settings; setup takes those out once, and then this file
//   .gp/chrome-profile/   the agent's one shared Chrome's profile, which keeps the owner's sign-ins (gp chrome, chrome.mjs)
//   .gp/chrome.lock       held by the start of that Chrome, so that two starts make one
//   .gp/brand.json        the brand repository this machine uses: none, waiting to be added to one, being set up, or connected (gp brand, brand.mjs)
//   .gp/brand-sync.json   what the last round of the brand's saving did: {result, at, unsavedSince, error?} (gp brand watch)
//   .gp/brand.lock/       held while one conversation makes or joins the brand repository
//   work/brand/           the brand: the working tree of its Buzz git repository (profile.md, config.json, notes/, setup/, media/<machine>/)
//   work/                  the workspace root, in GHOST Protocol's layout (docs/layout.md):
//   work/agent/            the instance's home, a git checkout with its manifest and a CLAUDE.md
//   work/repos/, worktrees/, media/, desk/, scratch/   the layout's shared folders
//   .config/ghost-protocol/agent.json   the instance's settings file (start's GP_SETTINGS)
//   .local/state/ghost-protocol/agent/  start's own state (session id, turn, pane)
import { join } from "node:path";

export const DATA = process.env.GP_DATA || "/data";
export const GPDIR = join(DATA, ".gp");
export const NAME = "agent";
export const ROOT = join(DATA, "work");
export const L = {
  key: join(GPDIR, "agent.key"),
  config: join(GPDIR, "config.json"),
  tag: join(GPDIR, "auth-tag"),
  token: join(GPDIR, "claude-token"),
  persona: join(GPDIR, "persona.md"),
  agentState: join(GPDIR, "agent-state"),
  buzz: join(GPDIR, "buzz"),
  channelLog: join(GPDIR, "buzz", "channel.log"),
  relayCheck: join(GPDIR, "relay-check.json"),
  updateAvailable: join(GPDIR, "update-available.json"),
  releaseImages: join(GPDIR, "release-images.json"),
  releaseFirst: join(GPDIR, "release-first.json"),
  updateState: join(GPDIR, "update-state.json"),
  updateRequest: join(GPDIR, "update-request.json"),
  updaterSeen: join(GPDIR, "updater-seen"),
  handoff: join(GPDIR, "handoff.json"),
  updateAsked: join(GPDIR, "update-asked.json"),
  updateAuto: join(GPDIR, "update-auto.json"),
  noteNudge: join(GPDIR, "note-nudge.json"),
  previousVersion: join(GPDIR, "previous-version"),
  profile: join(GPDIR, "profile.json"),
  claudeDefaults: join(GPDIR, "claude-defaults.json"),
  // The owner's model and effort as a candidate for the client drop-in of managed settings, on a box with the root helper (managed.mjs).
  managedClient: join(GPDIR, "managed", "90-client.json"),
  claudeMdState: join(GPDIR, "claude-md.json"),
  allowlist: join(GPDIR, "allowlist.json"),
  hosted: join(GPDIR, "hosted.json"),
  others: join(GPDIR, "others.json"),
  othersOwed: join(GPDIR, "others-owed.json"),
  othersSeen: join(GPDIR, "others-seen.json"),
  serverTools: join(GPDIR, "server-tools.json"),
  instructions: join(GPDIR, "instructions.json"),
  restartOwed: join(GPDIR, "restart-owed"),
  wakingGifs: join(GPDIR, "waking-gifs.json"),
  pack: join(GPDIR, "pack.json"),
  backup: join(GPDIR, "backup.json"),
  backupLock: join(GPDIR, "backup-running.json"),
  backupState: join(GPDIR, "backup-state.json"),
  // The failed backup runs in a row, {step, count, since, at} (backupstate.mjs): the next run waits, longer after each failure, so a backup that keeps failing does not keep the box awake.
  backupFailed: join(GPDIR, "backup-failed.json"),
  restoreRun: join(GPDIR, "restore.json"),
  restoreFailed: join(GPDIR, "restore-failed.json"),
  restoreIdentity: join(GPDIR, "restore-identity"),
  pulse: join(GPDIR, "pulse.json"),
  signin: join(GPDIR, "signin.json"),
  signedIn: join(GPDIR, "signed-in"),
  signinChange: join(GPDIR, "signin-change.json"),
  signinBeside: join(GPDIR, "signin-beside."),
  stop: join(GPDIR, "stop.json"),
  restartPrompt: join(GPDIR, "restart-prompt"),
  nameSaid: join(GPDIR, "name-said.json"),
  guard: join(GPDIR, "guard.json"),
  guardState: join(GPDIR, "guard-state.json"),
  chromeProfile: join(GPDIR, "chrome-profile"),
  chromeLock: join(GPDIR, "chrome.lock"),
  brand: join(ROOT, "brand"),
  brandState: join(GPDIR, "brand.json"),
  brandSync: join(GPDIR, "brand-sync.json"),
  brandLock: join(GPDIR, "brand.lock"),
  zernioKey: join(GPDIR, "zernio-key"),
  onboarding: join(GPDIR, "onboarding.json"),
  onboardingState: join(GPDIR, "onboarding-state.json"),
  skills: join(DATA, ".claude", "skills"),
  // Claude Code's user rules folder, which it loads in every session: GHOST Protocol's own rules files there are named ghost-protocol-*.md (rules.mjs).
  rules: join(DATA, ".claude", "rules"),
  rulesState: join(GPDIR, "rules.json"),
  // What the owner decided about their agent, typed (owner.mjs, gp owner).
  owner: join(GPDIR, "owner.json"),
  ownerTold: join(GPDIR, "owner-told.json"),
  ownerOptions: join(GPDIR, "owner-options.json"),
  home: join(ROOT, NAME),
  claudeMd: join(ROOT, NAME, "CLAUDE.md"),
  manifest: join(ROOT, NAME, ".ghost-protocol", "instance.toml"),
  settings: join(DATA, ".config", "ghost-protocol", `${NAME}.json`),
  startState: join(DATA, ".local", "state", "ghost-protocol", NAME),
  claudeJson: join(DATA, ".claude.json"),
  // Claude Code's transcripts of the instance's home (its project folder: the path, every other character as -).
  transcripts: join(DATA, ".claude", "projects", join(ROOT, NAME).replace(/[^A-Za-z0-9]/g, "-")),
  claudeSettings: join(DATA, ".claude", "settings.json"),
  claudeCredentials: join(DATA, ".claude", ".credentials.json"),
  anthropicConfig: join(DATA, ".config", "anthropic"),
  // The work ledger (hooks/work-ledger): what a turn left running in the instance's claude, from the Stop and SubagentStop input (pulse.mjs, hooks/resume-recover).
  workLedger: join(DATA, ".local", "state", "ghost-protocol", NAME, "work.json"),
};
export const PLUGIN_ID = "ghost-protocol@ghost-protocol";
