# tools/release

`release` cuts a release tag. It is a dry run unless `--apply` is given. The tag workflow (below) runs it by itself when a version change lands on main and is green, so the steps by hand are for a re-run or an older commit.

```sh
tools/release/release            # the plan for the version in plugin.json, from the tip of origin/main
tools/release/release --apply   # make the annotated tag and push it; the release workflow runs on the tag
```

Run it from a clone of the repository that is released. It refuses unless:

- the tag is `v<version>`, where `<version>` is the one in `.claude-plugin/plugin.json` at the commit it tags;
- the tag is new, on the remote and here, and higher than every existing `v*` tag (a pre-release is below its release); a tag is never moved or deleted;
- the commit is green: every check in `.github/required-checks` has completed with success, from the app the list names, no other check run on the commit has failed or is still running, and no commit status on it has failed or is pending.

`--commit <sha>` releases an older commit of `main` (the tag must then be that commit's version). `--wait <seconds>` reads the checks again (every `GP_RELEASE_POLL` seconds, 20 by default) while nothing has failed and some are still running, for up to that long. `--ignore-check <name>` leaves out GitHub Actions' check runs of that name (not a required one). The push is plain, never forced; a push the remote refuses exits 3. Tests: `tools/release/test`, in temporary repositories with a stand-in `gh`.

## The bump workflow: every merge of shipped code becomes a release

`.github/workflows/release-bump.yml` runs `tools/release/ci/bump` on every push to `main` of the private source (never on the public copy, and only where the merge App is set up). Nobody chooses when to release:

1. **What is pending.** The step reads `main` as it is now: the commits of its first-parent history after the last version change (a commit whose `plugin.json` version differs from its first parent's) that change a file `tools/release/no-bump` does not name. That list names docs, tests and the paths that are never published; anything it does not name makes a release, so a mistake there releases rather than holds back. CI changes (`.github/workflows/`) make a release. Nothing pending, nothing happens. This first step has no credential: it reads the job's own checkout of `main` (a full clone, made at the job's start) and never fetches, as the repository is private. Only the second step fetches `main`, with the App's token, and works out everything again from what it fetched.
2. **No loop.** The bump's own merge is a version change, so it is never pending, and it opens no other bump.
3. **The version.** A patch, once per release, however many merges it holds. A label `release:minor` or `release:major` on a pending merge's pull request raises it; the highest wins. A version on `main` that is not `x.y.z` is refused: set the next one by hand.
4. **The pull request.** One commit on `main`'s tip, by "GP Publisher": `plugin.json`'s version line and `tools/release/notes.md`, the release's notes, one line per pending merge (its title, without its number or a hold's reason). Before it is pushed, `main` is read again, and a commit that would change anything else against it (`main` moved during the run, say) is refused, red, with nothing pushed. It goes to the one branch `release/next`, forced with a lease on the head read before the push, in one move to the finished commit (made on `release/next-draft`, which is then deleted), so that an open pull request is never empty and GitHub never closes it. The pull request from that branch is edited, or opened when none is open. A later merge updates it: the same version, one more line in the notes.
5. **Versions that never shipped.** The notes start at the last released version: the newest version change whose `v<version>` tag is on the public repository (`plugin.json`'s `repository`, read with an anonymous `git ls-remote`, no token sent). A version merged but never tagged (its public Tests run failed, say) did not ship, so the next release's notes name its merges too. What is pending, and so the bump itself, still counts from the last version change. A public repository that cannot be read refuses, with nothing pushed.
6. **Merges close together.** One run at a time, never cancelled, and each run reads `main` as it is then, so a run GitHub drops from the queue loses nothing. A merge that lands after the bump's last update and before its merge goes out in that release, and the next bump's notes name it, with the version it went out in.
7. **The merge.** The bump pull request merges by policy (`merge-by-policy.yml`) once its checks pass, with no approval: it changes nothing under `.github/`. Its merge is published, and the tag workflow below tags it.

The credential is the merge App's: the same App, key (`MERGE_APP_PRIVATE_KEY`, in the `merge-by-policy` environment, which deploys from `main` only) and permissions as the merge. Its token is minted only when a release is pending, for this repository alone, with `contents: write` (the branch) and `pull-requests: write` (the pull request), and ends with the job. A pull request opened with the run's own token would start no workflow, and could never go green. Tests: `tools/release/t/bump.sh`.

## The Claude Code pin: it follows Claude Code's releases

`.github/workflows/claude-code-pin.yml` runs `tools/release/ci/claude-code-pin` once a day, started by a clock outside this repository. An agent's own Claude Code never updates itself, so every agent runs a version that was tested here.

1. **The version.** The newest one that has been out for the waiting time, is not above the release channel's, and is not on the never list. `tools/release/claude-code.conf` holds all three. It is never lower than the pin. The three checksums come from that version's own manifest; a manifest with one missing is refused, and the pin stays.
2. **The pull request.** One, from `claude-code/next`. A newer version updates it. Its tests start at most once a day.
3. **The merge.** By policy, like any other, once its checks pass. The PR check `claude-code-pin-only` makes the pin again from the manifest and compares. Evals that did not run (the daily cap, a usage limit, the outage switch) do not count as a pass here: the next daily look starts the tests again.
4. **A version that fails** stays out, in the open pull request, and the team channel is told which tests failed.
5. **To go back,** revert the pin and add `never <version>` to `claude-code.conf`, in one pull request.

It uses the bump workflow's App and environment. Tests: `tools/release/t/claude-code-pin.sh`.

## The tag workflow: a version change on main tags itself

`.github/workflows/release-tag.yml` runs `tools/release/ci/tag` when the Tests run of a push to `main` has passed. The pull request that changes the version in `.claude-plugin/plugin.json` is the decision to release, and the bump workflow above opens it. Once it is merged and published, the tag follows with no step by hand:

1. The job runs only for a Tests run that was a push (not a pull request, a merge group or a run by hand), on `main`, of this repository (not a fork), that passed, and only in a public repository: the private source this one is published from never tags.
2. `ci/tag` reads the commit's `plugin.json`. A commit whose version is the same as its first parent's is not a version change, and nothing happens. Nor when `v<version>` is already there: a tag is never moved or used again.
3. It runs `release --apply --commit <sha> --wait 1800 --ignore-check release-tag`: the same checks as by hand (every check and status green, the version higher than every tag). A check that is still running when Tests ends is waited for (up to `GP_TAG_WAIT` seconds); the job's own check is left out. A red commit, one still running at the end of the wait, or a version that is not higher, is not tagged, and the job fails, saying why.
4. The tag is annotated, made as "GP Publisher" with a noreply address, and pushed plainly. A push the remote refuses is not tried again: if the tag is there by then, it was tagged elsewhere and the job passes; if not, it fails.
5. A tag pushed with the run's own token starts no workflow, so `ci/tag` starts `release.yml` on the tag (`gh workflow run release.yml --ref v<version>`). That run is the same as a pushed tag's: the release, then the release check and the promotion.

The credential is the workflow run's own token: GitHub makes it for each run and it ends with the job, so nothing is stored. Its permissions are the tag (`contents: write`), starting the release workflow (`actions: write`), and reading the commit's checks and statuses. Tests: `tools/release/t/tag.sh`, which also evaluates the job's condition against each kind of run.

## agree

`tools/release/agree` is the one check that everything naming a release's version names the same one: the tag, `plugin.json`, the image's label (and its `GP_IMAGE_VERSION`) and the pin in the installers, `get.sh` and `get.ps1`, as the release fills them in (`<image>:<version>@<digest>`, with the digest of the pushed image). It names each place that differs and exits 1, so the release stops. Places not given are said to be skipped. The release job runs it twice: before it builds, on the tag and `plugin.json`, and after, with the image and the filled installers.

```sh
tools/release/agree --tag v1.2.3 --image-version 1.2.3 --image-digest sha256:<64 hex> --get-sh get.sh --get-ps1 get.ps1
```

## ci/run

`tools/release/ci/run` is what `.github/workflows/release.yml` runs on a tag. From a clean checkout of the tag it:

1. checks that HEAD is the tag's commit, runs `agree` on the tag and `plugin.json`, and runs the scan's public words over the tree;
2. registers arm64 emulation if the machine has none (an enabled aarch64 entry with the `F` flag in `/proc/sys/fs/binfmt_misc`), with Docker's own route: `docker run --privileged tonistiigi/binfmt --install arm64`, the image pinned by digest;
3. builds `linux/amd64` and `linux/arm64` in one buildx build from `docker/Dockerfile` and pushes `<registry>/<owner>/<name>:pre-<version>`. Not `:<version>`: that tag is added when the release is promoted (see "Ours first" below). An image already at either tag is kept, never rebuilt. The build's finished steps are kept as `:build-cache` and reused by the next release (see "What an update downloads" below);
4. checks that both platforms are in the pushed image, and starts `gp` and `claude` in each (the arm64 one under emulation);
5. fills the image and its digest into `get.sh` and `get.ps1`, writes `SHA256SUMS` and `release-notes.md` (all in `release-out/`). Its "What changed" is `tools/release/notes.md` when that file's first line is `# <tag>` (the bump's notes), and the log since the previous tag otherwise;
6. runs `agree` again, now with the image's label and digest and the two filled files;
7. makes the GitHub release as a pre-release with those three files (or replaces the files and notes of one that exists and is still a pre-release; a promoted one is left as it is). The release workflow's check job then runs the release check, and promotes it when the check is clean (see "Ours first" below).

Its settings are environment variables (see the top of the script): `GP_RELEASE_TAG` is required; `GP_RELEASE_REGISTRY`, `GP_RELEASE_LOGIN=0` and `GP_RELEASE_GITHUB=0` let it run against a local registry with no GitHub release; `GP_RELEASE_DRY=1` checks and prints the plan only. Only the run's own token is used, and it goes to the registry on stdin.

To try it without GitHub: start a registry (`docker run -d -p 127.0.0.1:5000:5000 registry:2`), check out a tag of the public tree, and run it with `GP_RELEASE_REGISTRY=localhost:5000 GP_RELEASE_LOGIN=0 GP_RELEASE_GITHUB=0`.

## What an update downloads

Docker downloads only the layers an install does not have. The two big ones, the system packages and Claude Code, are the same layers from one release to the next, because each release takes them from `<image>:build-cache`, where the release before kept its finished steps. Building them again would not do: `apt-get` never gives the same bytes twice.

- **The system packages** are built fresh once a week (`GP_PACKAGES_WEEK`, the UTC week, in `docker/Dockerfile`), so their security updates come in. Claude Code stands on top of them, so it is a new layer then too. For an urgent one in the middle of a week, delete the package's `build-cache` tag before the next release: it then makes every step anew.
- **Claude Code** is a new layer when `install/pins.env` or its installer changes. The system packages stay.
- **A new `node:22-bookworm-slim`** makes both new.
- **`build-cache`** is not a plain `x.y.z` tag, so no install's update check sees it. Without it (it was deleted, or could not be written) a release still builds; the update to it is then a big download, once.

Keep what changes in every release below the two steps in `docker/Dockerfile`. `tools/release/t/image-reuse.sh` builds releases one after the other against a local registry and compares their layers.

## rehearse

`tools/release/rehearse` is the staging proof's first half, run on this machine with no GitHub and no secret: it publishes a commit (default `HEAD`) into a new local bare repository with `tools/publish/publish` (which scans first), checks that the published tree is exactly the allowlist's export, clones it, tags `v<version>` on the public commit and runs `ci/run` there. By default `ci/run` is a dry run. `--build` does the whole release against a local registry (both architectures, the digest in `get.sh` and `get.ps1`, the notes, no GitHub release); that needs Docker and takes a while, as the arm64 half runs under emulation. The real staging repository is the same steps, with the publish and release workflows doing them.

## Ours first: a release is a pre-release until the release check runs it cleanly

A release reaches people three ways, and while it is a pre-release none of them offers it:

- `releases/latest/download/get.sh` (and `get.ps1`): GitHub never makes a pre-release the latest.
- An agent's update check (`gp update check`, every hour): it reads the image repository's tags and offers only plain `x.y.z` ones. The release run pushes `:pre-<version>`, so no install is asked to update to a pre-release.
- The Buzz plugin: it pins `<image>:<version>`, the tag alone, which is not in the registry before the promotion.

What does reach it before then: `releases/download/v<version>/get.sh`, the exact version's address. Its pin, `<image>:<version>@<digest>`, pulls by the digest whether the `<version>` tag is there or not (checked on Docker's containerd image store and its classic one). That is how the release check runs it first.

The steps, in order, all in the release workflow's run, right after the release job:

1. `tools/release/ci/check` installs the release as a person does, with the release's own `get.sh`, on GitHub's runner. The agent's relay is a throwaway one on the same runner (`tools/release/check/relay.yml`: Block's relay and the three services it needs, each image pinned by digest in the workflow), with a login for every client, membership required and owner attestations on. The relay's owner is a key made for the run, and the agent's owner; the owner attests the agent, and the agent takes it (`gp attest`, `gp auth-tag set`). Nothing of it outlives the run: no key, no relay identity, no data. It watches the agent for 10 minutes once it has settled, and writes what it saw as a record, `gp-release-check/1`, and the run's summary. It runs two ways, chosen by one repository secret:
   - with `GP_RELEASE_CHECK_CLAUDE_TOKEN`, a Claude setup token, given to `gp claude token` on stdin: the agent must reach `gp status` state running, relay connected, Claude active and no error, and stay there. Its channel is up on the relay, and Claude Code runs;
   - without it: the agent cannot start its session and waits in `needs-claude`. The check holds what it can without one: state `needs-claude`, relay connected (the agent's own login, which the relay admits only as a member's agent) and no error. The summary says, in one line, that Claude and the channel were not checked.

   Either way the container must run the image `get.sh` pins (its digest), and is never started again (restarts 0). Anything else fails the check: the job fails with the reason, and the release stays a pre-release.
2. `tools/release/mark promote v<version> --check <record> --apply` judges the record against the release, and refuses (exit 2, naming every reason) unless:
   - the check ran this release: the record's version, and the version the agent said, are the tag's, and its image is the one the release's `get.sh` pins (the digest);
   - cleanly: the check's own result is clean, with no restart, and `gp status` as above for the way it ran;
   - for long enough: watched `--min-up` minutes (10 by default).

   It then clears the pre-release mark, makes it the latest release when it is the highest full one, and puts "Promoted on <date>, after the release check had run it cleanly on GitHub's runner for <time>." in place of the notes' pre-release line. A check without the token adds "Claude and the channel were not checked." to that line.
3. `tools/release/ci/promote` adds the plain tag, `<image>:<version>`, to the digest the release's `get.sh` pins: the same manifest, byte for byte. From then on every install's update check offers it, and the plugin can pull it. It reads the release again and refuses one that is still a pre-release, a draft or withdrawn, or whose notes do not lead with the line `mark promote` writes; a pin that is not the digest of `<image>:pre-<version>` (the image the release run pushed); and a `<version>` tag that is there for another digest (a tag is never moved); run again, it has nothing to do. The check job runs it itself: a release edited with the run's own token starts no new run. The promote job runs it on GitHub's `released` event, for a release promoted by hand. By hand it needs a registry sign-in with write access to the package. `GP_RELEASE_GITHUB=0 GP_RELEASE_LOGIN=0 GP_RELEASE_DIGEST=sha256:<64 hex>` runs it against a local registry.

To run the check by hand, on a machine with Docker and compose: set the four `GP_CHECK_*_IMAGE` variables to the workflow's, `GP_RELEASE_TAG`, and `GP_CHECK_GET_SH` to a downloaded `get.sh` (or `GH_TOKEN` and `GITHUB_REPOSITORY` to read the release's own), then run `tools/release/ci/check`. `GP_CHECK_MINUTES` shortens the watch, and `GP_CHECK_OUT` says where the record goes. It uses the compose project `gp-release-check` and the container its install makes, and removes both when it ends.

What this does not do: once promoted, `<version>` stays in the registry. A release withdrawn after that (below) is no longer the latest on GitHub, but an install's update check still offers it while it is the highest `x.y.z` tag; the fix there is the next release. An agent that updates itself (`docker/gp/autoupdate.mjs`) does not take it: it takes only full releases on GitHub's list, a day after they were published. So a bad release that is withdrawn within a day reaches only those who press **Update**.

## mark

`tools/release/mark promote <tag> --check <record>` and `tools/release/mark withdraw <tag> --reason <words>` are the steps after a release. A release is made as a pre-release; `promote` clears that mark, once the release check has run it cleanly (the record and what it must show are above; the release workflow runs it), and makes it the "latest" release when it is the highest full one. `withdraw` marks a bad release: it is a pre-release again (GitHub never offers a pre-release as the latest), its notes lead with `WITHDRAWN: <reason>`, and the highest remaining full release becomes the latest, so `releases/latest/download/get.sh` goes back to a good one at once. A dry run unless `--apply` is given. Nothing is deleted and nothing is pushed to git: no tag, release or image goes away, and a withdrawn release's image stays under its own version.
