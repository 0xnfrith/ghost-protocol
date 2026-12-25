# pr-scan: what every pull request is checked for

Every pull request is read for keys, for actions that are not pinned, for text from outside in a command, for hidden characters in the files agents read, and for the known holes and new packages it brings in. The rule for all of them: **report first, block only on what was never wrong.**

```bash
node tools/pr-scan/scan.mjs              # this branch against origin/main: exit 1 is something to fix, exit 2 is "could not check everything"
node tools/pr-scan/scan.mjs main         # the known holes of the commit that is checked out
node --test tools/pr-scan/test/*.test.mjs
```

It needs git and Node, and Go only for the few pull requests that can bring in a call of a known hole. It has no dependency, holds no key and changes nothing. Commit first: it reads commits, not the files that are open.

The program is the same in each of our repositories. `settings.json` and `allowed.json` are a repository's own; a change to anything else is made in all of them.


## What it reads, and what blocks

| Part | With | Blocks | Reports |
|---|---|---|---|
| Keys, in what each commit of the branch wrote: its files, its message, and of a merge what a person wrote into it | gitleaks, its rules and ours (`gitleaks.toml`) | a key of a known kind outside a test file: the list under `blocks.keys` in `settings.json` | the other kinds, and every key in a test file (`keys-in-tests/...`) |
| Workflow files (`.github/workflows/`, and `action.yml` in every folder, a test's too) | zizmor, three of its rules | an action that is not named by the full id of a commit, or an image used as one without its digest (`unpinned-uses`); text that somebody outside can set, inside a command (`template-injection`) | a value inside a command that somebody outside may set (`template-injection-unclear`); an image that a job runs in or beside, without its digest (`unpinned-image`); a file with an action's name that is none to zizmor (`no-action`), or that zizmor can't read (`unread-action`) |
| Hidden characters, control characters among them | `lib/hidden.mjs` | in a file that agents read (`agentFiles` in `settings.json`) | in another file that is no test (`other-file`); a file that agents read and that is no text (`unread-file`) |
| Known holes in packages | OSV-Scanner on the lock files, govulncheck on our Go code | a hole that this branch brings in and our Go code really calls (`called-hole`) | another hole that it brings in (`new-hole`); a new call of a hole in a version that main uses already (`new-call`); a change after which our Go code can't be read whole, such as a `go.work` (`unread-go`) |
| New packages | the lock files, deps.dev | nothing | a version that is less than a day old (`young-version`), and of each new package its OpenSSF Scorecard mark and its age |
| The scan itself | `scanStart` and `scanFiles` in `settings.json` | nothing | each file of it, and of what starts it, that the branch changes (`scan/changed`), the workflow files before every other line |

**Only what the branch adds counts.** What main has already stops nobody, also when its file is renamed or split.

**A found key is never shown.** gitleaks writes its report with every value taken out, and of that report only the rule, the file, the line and the commit are used. A lock file may name a package by an address, and an address can hold a token: it is neither shown nor sent to osv.dev or deps.dev, and the report says `(a version that is an address)` in its place. A key that was pushed is known to others from then on, also when a later commit takes it out: have it replaced where it was made. That is why a builder runs the scan before the first push (`tools/check/check changed` does).

**A pull request does not judge itself.** The job takes the scan out of main, as main is at that moment, and that copy reads the pull request before any code of the pull request runs. A change of the scan counts from the next pull request on; its tests run last. Each changed file of the scan, of its tests and of what decides whether it runs is a line in the report, and the reviewer reads those first. One thing is left to the reviewer alone: what starts the scan, since GitHub runs the pull request's own copy of the workflow files (`scanStart`). When one of them changes, that line stands before all others; and a pull request whose run has no log of this scan was not scanned, whatever else is green. `test/job.test.mjs` runs the steps of the workflow against pull requests that try it. On a builder's machine the branch's own copy is started, and hands over to main's when the two differ.

**Nothing else in a pull request turns a check off:** no `gitleaks:allow`, no `.gitleaksignore`, no `zizmor: ignore`, no settings file of a scanner, no `.gitattributes`, no `go.work`. The one way past a block is a line in `allowed.json`, which the reviewer sees in the diff and the scan goes on to report with its reason:

```json
{ "check": "keys", "rule": "buzz-private-key", "file": "docs/guide.md", "why": "a made-up key, which the guide shows" }
```

It counts in the pull request that brings it. Use it for a made-up value that is in an earlier commit of the branch already. A made-up value belongs in a test file, put together from two parts.

**What it does not see.** A key inside a picture, a font, a sound, a PDF or a packed file, and a key that is encoded or cut in parts. A key of no known kind (below). The Go part runs when `go.mod` or `go.sum` changes, or when a file that is no test imports a package of somebody else that it did not import before: a new call into a package that the file imports already is seen by the daily read of main. It reads the module in the root; of another module only the lock files are read.

**When a part can't do its work.** Each part is on its own, so what the others found is still named. gitleaks and zizmor see only what a pull request adds, and what slips by them once no later scan sees: when one of them can't finish, the job is red. One that died is started a second time first (`SECOND TRY`). When the machine or the network was the cause, the line `DID NOT FINISH` names the scanner and why (`killed, probably out of memory`), and a repeat of the job is enough. The line `could not check` is anything else, such as a workflow file that is not valid. The report counts both. Where the daily read runs, it counts the jobs that a scanner did not finish over the last 100 merged pull requests, and more than one makes it red: then the cause is repaired, and not the rule. Only the packages hinder nobody: a scanner or a service that does not answer there is a line `NOT CHECKED`, and so is a version whose age nobody gives yet. The daily read sees what was missed. A report shows 500 lines and counts the rest, and a branch with more than 100,000 doubtful values is not compared with main at all: the scan says so.

## Which rules block, and how that was measured

Each rule was run over the last 100 merged pull requests of this repository, each against the main it was merged into (2026-12-23), and the key rules over the whole history of main too (311 merges).

Nothing was found by any rule, so no pull request was stopped and no line reported. The scan took less than a second on average, and 2 seconds for the longest.

What the other rules are, and why, comes from the same reading of a larger repository beside this one: `generic-api-key` named 243 lines there and not one was a key, so it is dropped; `cloudflare-api-key`, `curl-auth-header` and `stripe-test-key` were wrong now and then, so they report.

## Every report has a reader

The pull request's reviewer writes a line for each reported line, in the review on GitHub:

```text
Scan right: holes/new-hole web/pnpm-lock.yaml
Scan wrong: hidden/other-file src/text.js:12
```

Right means that what the line says is there. A made-up key in a test file is right: the line says that a value with the form of a key is in a test file, and you have looked that it is made up. Code that is no key is wrong.

The daily read counts the marks over the last 100 merged pull requests and is red when a rule must change: one that was wrong more than once is dropped (`dropped` in `settings.json`), one that blocks and was wrong once goes back to a report, and one that was right every time, over 100 merges that were all scanned, may block. `never` names the rules that stay a report whatever the marks say, and so does every key in a test file.

## What was published since

A pull request shows the holes it brings in. What was published about a package that main has already is read once a day by the maintainers, outside this repository, with the same program:

```bash
node tools/pr-scan/scan.mjs main           # every known hole of the commit that is checked out
```

## New packages wait a day

A version that was published less than a day ago is not taken: most stolen packages are found on their first day. The scan reports one (`young-version`), and npm holds it back when a version is chosen with `--before`: `npm update --before="$(date -u -d '1 day ago' +%FT%TZ)"`.

## The scanners

`tools.json` names each one by its exact version, its maker's release page and two checksums, of the file and of the program in it. The program is checked again each time it is used. govulncheck has no release file: its maker publishes it as a Go module, so its pin is `govulncheck/go.mod` with `go.sum`, and it is built on the machine. They are kept in `~/.cache/pr-scan`, or where `PR_SCAN_CACHE` says. In CI gitleaks and zizmor come from an artifact at GitHub: a job that finds none fetches them from their makers and keeps them for the next ones, for 7 days. Each is checked against its pin before it is used (`bringTools` in `lib/tools.mjs`), and nothing of the artifact is unpacked, so it does not matter who wrote it. Never take them from GitHub's cache: a pull request can write an entry there, and unpacking one can put a file anywhere on the machine, over this scan too.

To take a newer version: change the version and both checksums (the maker's published one, and `sha256sum` of the program, each written `sha256:<checksum>`), run the tests, and run the scan over the last merged pull requests before a rule that is new or changed blocks.

## In CI

The job `pr-scan` of `.github/workflows/gates.yml`, which `tests.yml` calls for every pull request, and `all-tests` waits for it. It passes at once on anything but a pull request. It runs main's copy first and the tests of the branch's copy last. It holds no secret and its token is read-only. A merge group and a push to main have no run of it: they bring only commits that a pull request's run has read. The secret scan beside it (`secret-scan`) goes on to read the whole history.
