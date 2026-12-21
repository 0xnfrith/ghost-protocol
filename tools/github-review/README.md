# gp-github-review

The session's side of a key service's GitHub review action: a reviewer agent posts a review on a pull request as its GitHub App, without ever holding the App's key, a JWT or a token. The key service's [GitHub App slot](../../README.md#the-github-app-slot) holds the key and does the work; this client holds no key, sends one request to the key service's socket and prints the answer.

```sh
gp-github-review [--socket <folder>] [--slot <organisation>] [--json] [--comments <file>] review <owner/repo> <pr> <head-sha> <APPROVE|REQUEST_CHANGES|COMMENT> [<body> | -]
gp-github-review [--socket <folder>] [--slot <organisation>] [--json] fingerprint
gp-github-review [--socket <folder>] [--slot <organisation>] [--json] app
```

- `review` posts one review, pinned to `<head-sha>`, the full 40-character id of the head commit the reviewer read. With `-`, the body is read from stdin. `REQUEST_CHANGES` and `COMMENT` need a body. The key service decides what may be posted, and a refusal names its check (below). If the head moves while the review is being posted, or the pull request becomes held or a draft, the answer is not ok ("the head moved while the review was posted"), and it names the review that was posted: the repo's branch rules dismiss it, or the lead deals with it.
- `--comments <file>` adds the review's inline findings: a JSON list of `{ "path", "line", "side", "body" }`, each a file of the repository (relative), a line of the pull request's diff (`side` `RIGHT`, the head's, the default, or `LEFT`, the base's) and the finding. Every finding goes in the one review, inline on its line, never as a comment of its own. At most 50, each at most 8,000 bytes, and in a repo that is not private each is held to the public-text rules with its file's name.
- `fingerprint` prints the App key's fingerprint, as GitHub shows it. It makes no request to GitHub.
- `app` asks GitHub about the App (`GET /app`): its id, slug, owner and permissions.
- `--socket` names the key service's socket folder, `/run/ghost-protocol-key/<name>`. Without it, `GP_KEY_SOCKET` does, or else the one key service on this machine with a GitHub socket.
- `--slot` names the key service's slot: a key service holds one GitHub App for each organisation its reviewer reviews for, the first unnamed (`github.sock`) and each other named by its organisation, in lower case (`github-<organisation>.sock`, set up with the key service's `--github-slot`). Without it, a review goes to the slot named like the repo's owner, in lower case, when the key service has it, else to the first; `fingerprint` and `app` go to the first. The key service checks the repo against its own allowlist either way, so a wrong slot refuses and posts nothing.
- `--json` prints the key service's answer as it came: `{"ok":true,...}` or `{"ok":false,"error":"..."}`.

A body on stdin over 60,000 bytes is refused here, before anything is sent.

Exit codes: 0 done; 1 refused (the reason on stderr); 2 usage; 3 posted through the broker, but the pull request changed after the post (below).

**A refusal is one line on stderr, `refused: <check>: <clause>`.** The checks the key service holds a review to, in the order it runs them:

| Check | Refused when |
|---|---|
| `repo` | the repo is not on the key service's list (or the pull request is in another repo) |
| `event` | `COMMENT`, unless the key service's settings allow it: post `APPROVE` or `REQUEST_CHANGES` |
| `open` | the pull request is not open |
| `head` | the head is not `<head-sha>`: read the pull request again |
| `hold` | the title starts with `HOLD:` (any case, after leading spaces) or the pull request has the `hold` label |
| `draft` | the pull request is a draft |
| `own-pr` | the pull request is the reviewer's own (its author is the reviewer's App) |
| `own-commit` | a commit is authored by the reviewer's own identity; also when it has more than 100 commits, or the commits could not be read |
| `public-text` | in a repo that is not private, the body fails the public-text rules (the clause names the rule, a neutral word, never the text that matched), or checking it took too long |

A failure that is no limit (no token, no answer from GitHub) names no check: `refused: <clause>`. The client repeats none of this: the settings and the facts are on the key service's side. The key service posts nothing on a refusal.

The checks cannot tell a reviewer's own commit from a builder's when they share one author, so keeping a reviewer off its own pair's work stays a matter of who is asked to review.

## Through the review broker (`GP_SITREP_URL`)

With `GP_SITREP_URL` set (the broker's address, `https://<host>[:port]`), `review` does not use a GitHub App key on this machine at all. It sends one request to the broker's `POST <GP_SITREP_URL>/github/review`, and the broker posts the review as the reviewer App of the repo's organisation (`section9-reviewer` or `0xnfrith-reviewer`). Unset, everything above is as it was. `fingerprint` and `app` always ask the key service's GitHub slot: they are about a key on this machine.

- **The body** is exactly `{"repo","pr","head_sha","event","body"}`, checked here first with the key service's own checks, so a request of the wrong form is refused before anything is signed or sent. The broker posts `APPROVE` or `REQUEST_CHANGES` only: `COMMENT` is refused here (`refused: event: ...`). `--slot` is a usage error: The broker picks the App.
- **The signature** is `Authorization: Nostr <base64 event>`, a NIP-98 event (kind 27235) with exactly the tags `u` (the exact address), `method` (`POST`), `payload` (the sha256 of the exact body) and a random `nonce`, signed by the agent's relay key. The first of these that is there signs, a signer named outright before one found by default:
  1. the key service's `git.sock` in the `--socket <folder>` (a `--socket` folder with no `git.sock`, a GitHub slot's, names no signer);
  2. the key file `GP_KEY_FILE` names;
  3. the key service's `git.sock` in the `GP_KEY_SOCKET` folder;
  4. the default key file, `<GP_DATA or /data>/.gp/agent.key`, when it can be read (a box where the agent holds its own key file);
  5. the one key service on this machine with a `git.sock`.

  A key file signs as `gp-github-token` signs its `/github/token` asks. A key service's `review-broker` action signs for the broker's `POST /github/review` at the address set up in the key service's own settings (`GP_SITREP_URL` in its settings file) and for nothing else: another address, another method or another of the broker's endpoints is refused. The two addresses must be the same, or nothing is sent.
- **The answer**, never retried:
  - posted: `posted: APPROVE on <repo>#<pr> at <sha> (review <id>, as <app>)`, exit 0;
  - a refusal: `refused: <check>: <why>`, exit 1, as the key service's refusals read;
  - `409 moved` (`"posted":true`): the review was posted, and then the head moved, the pull request became held or a draft, or the broker could not read it again. It prints `posted, but the pull request changed: review <id> ...` and exits 3. It is not posted again;
  - a redirect, 404 or 405 with no answer of the broker's: exit 1, `refused: not posted: ...` (the request reached no review endpoint);
  - no answer, or another one that is not the broker's: exit 1, saying that it is not known whether the review was posted.
- `--json` prints the broker's answer as it came, except that C1 control characters and text-direction marks are written as `\u` escapes; an answer that is not JSON prints nothing on stdout.
- `GP_SITREP_URL` is `https://<host>[:port]` and nothing more: the broker routes `/github/review` at its root alone, so an address with a path is refused here and by setup. The address is written one way on both sides: the host in lower case, a default port dropped, then `/github/review`. The broker compares the event's `u` with its own address in that form.
- Any `GP_SITREP_URL` in the session's environment sends every `review` through the broker: `COMMENT` and `--slot` are then refused. Set it only for the reviewer's own command, not session-wide for other tools.

The settings a reviewer needs: `GP_SITREP_URL` in the session's environment, and on exe.dev the same `GP_SITREP_URL` in the key service's settings file (setup writes it into `buzz.env`). Where the agent holds its own key, the key file `gp init` made. No GitHub App key, and no key service GitHub slot.

It needs node 22 or later, and only the module beside it in this checkout (through the broker with the key file, also the adapter's installed `nostr-tools`, as a GHOST Protocol release has it) ([`adapters/buzz/src/github-review.mjs`](../../adapters/buzz/src/github-review.mjs)). A link to it from a folder on `PATH` works too. The key service (or, with `GP_SITREP_URL` set, the broker) checks every field again, and decides alone.
