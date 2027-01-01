"""The tests of .github/workflows/merge-by-policy.yml, its keyless wake, and merge-after.yml, which writes the open checks it waits for.

The policy step's script is run as GitHub runs it (bash -e -c <the step's text>, the step's env) against a stand-in `gh` that answers from a table and
logs each call with the NAME of the token it carried (read or app, never a value). A call the table does not hold exits 99, so a call the script was
not meant to make is a red test. Nothing here reaches GitHub. Standard library only: run with `python3 -I .github/merge-by-policy/test_merge_by_policy.py`.
"""
import base64, json, os, re, shutil, stat, subprocess, sys, tempfile, unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
WF = os.path.join(ROOT, ".github", "workflows")


def read(path):
    with open(path) as f:
        return f.read()


def code(text):
    """A workflow file without its comment lines."""
    return "\n".join(l for l in text.split("\n") if not l.lstrip().startswith("#"))


RAW = read(os.path.join(WF, "merge-by-policy.yml"))
WAKE = read(os.path.join(WF, "merge-by-policy-wake.yml"))
AFTER = read(os.path.join(WF, "merge-after.yml"))
WAKE_RUNS_ON = "    runs-on: ${{ vars.GP_CI_FAST_RUNS_ON != '' && fromJSON(vars.GP_CI_FAST_RUNS_ON) || vars.GP_CI_RUNS_ON != '' && fromJSON(vars.GP_CI_RUNS_ON) || vars.GP_CI_HOSTED_RUNS_ON != '' && fromJSON(vars.GP_CI_HOSTED_RUNS_ON) || 'ubuntu-24.04' }}"
HOSTED_RUNS_ON = "    runs-on: ${{ vars.GP_CI_HOSTED_RUNS_ON != '' && fromJSON(vars.GP_CI_HOSTED_RUNS_ON) || 'ubuntu-24.04' }}"


def step_run(raw, name):
    """The text of a step's `run: |` block, dedented, read from the file as GitHub reads it (no YAML library needed)."""
    lines = raw.split("\n")
    start = next(i for i, l in enumerate(lines) if l.strip() == "- name: " + name)
    i = next(j for j in range(start, len(lines)) if lines[j].strip() == "run: |")
    out = []
    for l in lines[i + 1:]:
        if l.strip() and not l.startswith(" " * 10):
            break
        out.append(l[10:])
    return "\n".join(out).rstrip() + "\n"


SCRIPT = step_run(RAW, "Switch auto-merge on or off by the policy")
FAILSAFE = step_run(RAW, "Switch off auto-merge after a failure")
ANSWER = step_run(AFTER, "Ask, write the open checks and start the merge job")

HEAD = "0123456789abcdef0123456789abcdef01234567"
OTHER = "89abcdef0123456789abcdef0123456789abcdef"
MAIN = "fedcba9876543210fedcba9876543210fedcba98"
BASE = "1111111111111111111111111111111111111111"
OPENED = "2026-11-10T09:30:00Z"
T0 = "2026-11-10T10:00:00Z"
RETARGET = "2026-11-10T11:00:00Z"
LATER = "2026-11-10T12:00:00Z"
SLUG = "merge-app"
OURS = SLUG + "[bot]"
CODEOWNERS = "# only this file waits for its owner\n/.github/CODEOWNERS   @owner\n/docs/owned/   @owner\n"

PR_Q = "api repos/o/r/pulls/7"
FILES_Q = "api repos/o/r/pulls/7/files?per_page=100&page=1"
CO_Q = "api repos/o/r/contents/.github/CODEOWNERS?ref=" + MAIN
TESTS_Q = "api repos/o/r/commits/%s/check-runs?check_name=all-tests&app_id=15368&filter=all&per_page=100" % HEAD
LINT_Q = "api repos/o/r/commits/%s/check-runs?check_name=lint&app_id=15368&filter=all&per_page=100" % HEAD
REVIEWS_Q = "api repos/o/r/pulls/7/reviews?per_page=100&page=1"
TIMELINE_Q = "api repos/o/r/issues/7/timeline?per_page=100&page=1"
HEADPRS_Q = "api repos/o/r/commits/%s/pulls?per_page=100" % HEAD
SIBS_Q = "api repos/o/r/pulls?state=all&head=o%3Afeature&per_page=100"
RULES_Q = "api repos/o/r/rules/branches/main?per_page=100"
STATUS_Q = "api repos/o/r/commits/%s/status?per_page=100" % HEAD
GRAPHQL = "api graphql"
EARLIER = "earlier heads"
ENABLE = "pr merge 7 --auto --squash --match-head-commit " + HEAD
DISABLE = "pr merge 7 --disable-auto"


def wq(suite):
    return "api repos/o/r/actions/runs?check_suite_id=%d&per_page=100" % suite


def pr(**over):
    d = {"state": "open", "draft": False, "title": "Add a thing", "base": {"ref": "main", "sha": BASE},
         "head": {"sha": HEAD, "ref": "feature", "repo": {"full_name": "o/r"}}, "created_at": OPENED, "user": {"login": "author"},
         "labels": [], "body": "What changes.", "changed_files": 1, "auto_merge": None, "mergeable_state": "blocked", "merged": False, "html_url": "https://github.com/o/r/pull/7"}
    d.update(over)
    return d


OUR_AUTO = {"enabled_by": {"login": OURS}, "merge_method": "squash"}
THEIR_AUTO = {"enabled_by": {"login": "owner"}, "merge_method": "squash"}


def run(name, status, conclusion, id, head=HEAD, at=T0, app=15368):
    return {"id": id, "name": name, "status": status, "conclusion": conclusion, "head_sha": head, "app": {"id": app}, "started_at": at, "check_suite": {"id": 900 + id}}


def runs(*r):
    return {"total_count": len(r), "check_runs": list(r)}


def wrun(**over):
    d = {"path": ".github/workflows/tests.yml", "event": "pull_request", "head_sha": HEAD, "head_branch": "feature", "created_at": T0,
         "pull_requests": [{"number": 7, "base": {"ref": "main"}}]}
    d.update(over)
    return {"workflow_runs": [d]}


def review(login, state="APPROVED", commit=HEAD, at=T0, id=60):
    return {"id": id, "user": {"login": login}, "state": state, "commit_id": commit, "submitted_at": at}


# The reviewer App's login, as MERGE_REVIEWER_LOGINS lists it. In no-approval mode too, a pull request is armed only once it has approved the head.
REVIEWER = "reviewer-bot[bot]"


def rules(approvals=1, dismiss=True, last_push=True, owners=True, checks=(("all-tests", 15368),)):
    return [
        {"type": "pull_request", "parameters": {"required_approving_review_count": approvals, "dismiss_stale_reviews_on_push": dismiss,
                                                "require_last_push_approval": last_push, "require_code_owner_review": owners}},
        {"type": "required_status_checks", "parameters": {"required_status_checks": [{"context": c, "integration_id": a} for c, a in checks]}},
    ]


def statuses(by_name, url="https://github.com/o/r/pull/7"):
    """The newest commit status of each name on a head, as GitHub answers it: {name: (state, description)}."""
    return {"state": "pending", "total_count": len(by_name),
            "statuses": [{"context": c, "state": st, "description": d, "target_url": url} for c, (st, d) in by_name.items()]}


def earlier(*commits, forced=(), before=None):
    """One page of the pull request's commits, the `linear-refs` status of each or None for none, and the ids of the heads a force push took away."""
    return {"data": {"repository": {"pullRequest": {"commits": commit_page([{"commit": c} for c in map(commit_with, commits)], before),
                                                    "forced": {"pageInfo": {"hasPreviousPage": False}, "nodes": [{"beforeCommit": x and {"oid": x}} for x in forced]}}}}}


def lost(*commits, before=None):
    """One page of the commits of such a head that are not on main, itself the last."""
    return {"data": {"repository": {"ref": {"compare": {"commits": commit_page(list(map(commit_with, commits)), before)}}}}}


def commit_with(x):
    return {"status": None if x is None else {"context": x}}


def commit_page(nodes, before):
    return {"pageInfo": {"hasPreviousPage": before is not None, "startCursor": before}, "nodes": nodes}


def files(*names):
    return [{"status": "modified", "filename": n} if isinstance(n, str) else {"status": "renamed", "filename": n[1], "previous_filename": n[0]} for n in names]


def history(*nodes, cut=False, **extra):
    """The auto-merge history as GitHub answers it: the newest events, and whether older ones were left out (`cut`). `extra` adds or replaces
    fields of the connection, e.g. a totalCount, which under the query's itemTypes filter counts all timeline items, not just the nodes."""
    conn = {"pageInfo": {"hasPreviousPage": cut}, "nodes": list(nodes)}
    conn.update(extra)
    return {"data": {"repository": {"pullRequest": {"timelineItems": conn}}}}


OFF_BY_GITHUB = {"__typename": "AutoMergeDisabledEvent", "createdAt": T0, "reasonCode": "repository_rule_violation", "actor": {"login": SLUG}}
OFF_BY_PERSON = {"__typename": "AutoMergeDisabledEvent", "createdAt": T0, "reasonCode": None, "actor": {"login": "owner"}}
OFF_BY_US = {"__typename": "AutoMergeDisabledEvent", "createdAt": T0, "reasonCode": None, "actor": {"login": SLUG}}
ON_BY_US = {"__typename": "AutoMergeEnabledEvent", "createdAt": T0, "actor": {"login": SLUG}}

PASSES = "passes"
TOO_LONG = "the pull request's auto-merge history is longer than this job reads"
UNREADABLE = "the pull request's auto-merge history could not be read"


def without_page_info(*nodes):
    h = history(*nodes)
    del h["data"]["repository"]["pullRequest"]["timelineItems"]["pageInfo"]
    return h


# Each answer GitHub can give for the auto-merge history, and how the step must end on it: past the guard, or red with this message.
HISTORY_ANSWERS = [
    ("a totalCount above the filtered nodes, none of them, as measured", history(totalCount=12), PASSES),
    ("a totalCount above the filtered nodes", history(ON_BY_US, OFF_BY_US, totalCount=12), PASSES),
    ("older events left out, no nodes", history(cut=True), TOO_LONG),
    ("older events left out", history(ON_BY_US, cut=True), TOO_LONG),
    ("older events left out, with a totalCount that fits", history(ON_BY_US, cut=True, totalCount=1), TOO_LONG),
    ("no pageInfo", without_page_info(ON_BY_US), UNREADABLE),
    ("a pageInfo without the flag", history(ON_BY_US, pageInfo={}), UNREADABLE),
    ("a null pageInfo", history(ON_BY_US, pageInfo=None), UNREADABLE),
    ("nodes that are an object", history(nodes={}), UNREADABLE),
    ("nodes that are a string", history(nodes=""), UNREADABLE),
    ("a node that is a string", history("x"), UNREADABLE),
] + [("the flag %r" % (v,), history(ON_BY_US, cut=v), UNREADABLE) for v in ("false", "true", 0, 1, None)]


def ended_as(r, how):
    """Whether a run of the step ended as `how` says (one of the answers' ends above)."""
    if how == PASSES:
        return r.exit == 0 and r.enabled
    return r.exit != 0 and not r.enabled and ("FAILED: " + how) in r.summary


def history_world(answer):
    w = ok_world()
    w[GRAPHQL] = {"out": answer}
    return w


def history_query(r):
    """The text of the history query the step sent, or None."""
    return next((c for c in r.calls if c.startswith("read api graphql ") and "HEAD_REF_FORCE_PUSHED_EVENT" not in c and " head=" not in c), None)


def ok_world():
    return {
        PR_Q: {"out": pr()},
        "api repos/o/r": {"out": {"full_name": "o/r", "allow_auto_merge": True}},
        RULES_Q: {"out": rules()},
        STATUS_Q: {"out": statuses({})},
        FILES_Q: {"out": files("plugins/x/src/plan.ts")},
        CO_Q: {"out": {"type": "file", "encoding": "base64", "content": base64.b64encode(CODEOWNERS.encode()).decode()}},
        TESTS_Q: {"out": runs(run("all-tests", "completed", "success", 40))},
        wq(940): {"out": wrun()},
        REVIEWS_Q: {"out": [review("reviewer-bot[bot]")]},
        TIMELINE_Q: {"out": [{"event": "labeled", "created_at": "2026-11-10T09:00:00Z"}]},
        HEADPRS_Q: {"out": [{"number": 7, "state": "open"}]},
        SIBS_Q: {"out": [{"number": 7, "state": "open", "head": {"sha": HEAD}}]},
        GRAPHQL: {"out": history()},
        EARLIER: {"out": earlier(None)},
        ENABLE: {"out": ""},
        DISABLE: {"out": ""},
    }


def changing(*names):
    w = ok_world()
    w[FILES_Q] = {"out": files(*names)}
    w[PR_Q] = {"out": pr(changed_files=len(names))}
    return w


def with_pr(w, **over):
    cur = dict(w[PR_Q]["out"])
    cur.update(over)
    w = dict(w)
    w[PR_Q] = {"out": cur}
    return w


FAKE_GH = r'''#!/usr/bin/env python3
import json, os, sys
d = os.environ["FAKE_DIR"]
key = " ".join(sys.argv[1:])
tok = os.environ.get("GH_TOKEN", "")
kind = "app" if tok == "app-token" else ("read" if tok == "read-token" else "other")
with open(os.path.join(d, "calls"), "a") as f:
    f.write(kind + " " + key + "\n")
world = json.load(open(os.path.join(d, "world.json")))
if key.startswith("api graphql ") and key not in world:
    words = [a for a in sys.argv if a.startswith("head=")]
    key = "earlier heads" if "HEAD_REF_FORCE_PUSHED_EVENT" in key else "lost " + words[0][5:] if words else "api graphql"
if key not in world and key.startswith("api repos/o/r/git/trees/"):
    sha = key[len("api repos/o/r/git/trees/"):].split("?")[0]
    entries = {}
    for k, v in world.items():
        if k.startswith("api repos/o/r/pulls/7/files"):
            for f in v.get("out", []) or []:
                for n in (f.get("filename"), f.get("previous_filename")):
                    if n:
                        entries[n] = ("blob", "100644")
    for n, tm in world.get("_modes", {}).get(sha, {}).items():
        entries[n] = tuple(tm)
    tree = [{"path": n, "type": tm[0], "mode": tm[1]} for n, tm in entries.items() if tm[0] != "absent"]
    sys.stdout.write(json.dumps({"sha": sha, "truncated": world.get("_truncated", False), "tree": tree}))
    sys.exit(0)
if key not in world:
    sys.stderr.write("unexpected gh call\n")
    sys.exit(99)
a = world[key]
if isinstance(a, list):
    p = os.path.join(d, "count.json")
    counts = json.load(open(p)) if os.path.exists(p) else {}
    n = counts.get(key, 0)
    counts[key] = n + 1
    json.dump(counts, open(p, "w"))
    a = a[min(n, len(a) - 1)]
if a.get("exit"):
    sys.stderr.write("boom\n")
    sys.exit(a["exit"])
out = a.get("out", "")
sys.stdout.write(out if isinstance(out, str) else json.dumps(out))
'''


class Result:
    def __init__(self, exit, calls, summary, out):
        self.exit, self.calls, self.summary, self.out = exit, calls, summary, out

    @property
    def writes(self):
        return [c for c in self.calls if " pr merge " in c]

    @property
    def enabled(self):
        return ("app " + ENABLE) in self.calls


def run_script(world, script=SCRIPT, **env):
    d = tempfile.mkdtemp(prefix="mbp-")
    b = tempfile.mkdtemp(prefix="mbp-bin-")
    try:
        with open(os.path.join(d, "world.json"), "w") as f:
            json.dump(world, f)
        g = os.path.join(b, "gh")
        with open(g, "w") as f:
            f.write(FAKE_GH.replace("#!/usr/bin/env python3", "#!" + sys.executable, 1))
        os.chmod(g, stat.S_IRWXU)
        e = {"PATH": b + ":" + os.path.dirname(sys.executable) + ":/usr/bin:/bin", "HOME": d, "LC_ALL": "C", "FAKE_DIR": d,
             "GITHUB_STEP_SUMMARY": os.path.join(d, "summary"), "GH_TOKEN": "app-token", "READ_TOKEN": "read-token", "APP_SLUG": SLUG,
             "GH_REPO": "o/r", "MAIN_SHA": MAIN, "EVENT_NAME": "pull_request_target", "EVENT_ACTION": "opened", "PR_NUMBER": "7", "HEAD_SHA": HEAD,
             "PR_TITLE": "Add a thing", "BASE_CHANGED": "false", "REVIEWER_LOGINS": "reviewer-bot[bot], second"}
        e.update(env)
        p = subprocess.run(["bash", "-e", "-c", script], env=e, capture_output=True, text=True)
        calls = read(os.path.join(d, "calls")).rstrip("\n").split("\n") if os.path.exists(os.path.join(d, "calls")) else []
        summary = read(os.path.join(d, "summary")) if os.path.exists(os.path.join(d, "summary")) else ""
        return Result(p.returncode, calls, summary, p.stdout + p.stderr)
    finally:
        shutil.rmtree(d, ignore_errors=True)
        shutil.rmtree(b, ignore_errors=True)


class Base(unittest.TestCase):
    def refused(self, r, why):
        self.assertEqual(r.exit, 0, r.out)
        self.assertEqual(r.writes, [], r.out)
        self.assertRegex(r.summary, why)

    def failed_closed(self, r):
        self.assertNotEqual(r.exit, 0, r.out)
        self.assertNotIn("app " + ENABLE, r.calls)
        self.assertIn("FAILED", r.summary)


class Qualifies(Base):
    def test_switches_on_squash_auto_merge_pinned_to_the_head_with_the_app_token(self):
        r = run_script(ok_world())
        self.assertEqual(r.exit, 0, r.out)
        self.assertEqual(r.writes, ["app " + ENABLE])
        self.assertIn("auto-merge is on", r.summary)

    def test_reads_use_the_read_only_token_except_settings_and_rules(self):
        r = run_script(ok_world())
        for c in r.calls:
            if c.startswith("app "):
                self.assertIn(c, ["app api repos/o/r", "app " + RULES_Q, "app " + ENABLE])
            else:
                self.assertTrue(c.startswith("read "), c)

    def test_auto_merge_someone_else_switched_on_is_left_alone(self):
        r = run_script(with_pr(ok_world(), auto_merge=THEIR_AUTO))
        self.assertEqual(r.writes, [])
        self.assertIn("already on", r.summary)

    def test_every_required_check_is_read_and_must_pass(self):
        w = ok_world()
        w[RULES_Q] = {"out": rules(checks=(("all-tests", 15368), ("lint", 15368)))}
        w[LINT_Q] = {"out": runs(run("lint", "completed", "success", 41))}
        self.assertTrue(run_script(w).enabled)
        w[LINT_Q] = {"out": runs(run("lint", "completed", "failure", 41))}
        self.refused(run_script(w), "did not pass")
        w[LINT_Q] = {"out": runs(run("lint", "in_progress", None, 41))}
        self.refused(run_script(w), "has not finished")


class Rules(Base):
    def test_main_requires_no_approval_merges_on_the_checks(self):
        w = ok_world(); w[RULES_Q] = {"out": rules(approvals=0)}
        self.assertTrue(run_script(w).enabled)

    def test_stale_approvals_not_dismissed(self):
        w = ok_world(); w[RULES_Q] = {"out": rules(dismiss=False)}
        self.refused(run_script(w), "dismiss stale approvals")

    def test_last_push_rule_off_in_review_mode(self):
        w = ok_world(); w[RULES_Q] = {"out": rules(last_push=False)}
        self.refused(run_script(w), "most recent push")

    def test_code_owner_rule_off(self):
        w = ok_world(); w[RULES_Q] = {"out": rules(owners=False)}
        self.refused(run_script(w), "code owner")

    def test_all_tests_not_required(self):
        w = ok_world(); w[RULES_Q] = {"out": rules(checks=())}
        self.refused(run_script(w), "do not include all-tests")

    def test_all_tests_required_but_pinned_to_another_app(self):
        w = ok_world(); w[RULES_Q] = {"out": rules(checks=(("all-tests", 1234),))}
        self.refused(run_script(w), "do not include all-tests")

    def test_a_required_check_not_pinned_to_an_app(self):
        w = ok_world(); w[RULES_Q] = {"out": rules(checks=(("all-tests", 15368), ("lint", None)))}
        self.refused(run_script(w), "not pinned to an app")

    def test_a_negative_approval_count_fails_closed(self):
        for n in (-1, -5):
            with self.subTest(n):
                w = ok_world(); w[RULES_Q] = {"out": rules(approvals=n)}
                r = run_script(w)
                self.failed_closed(r)
                self.assertIn("negative number of approvals", r.summary)

    def test_no_pull_request_rule(self):
        w = ok_world(); w[RULES_Q] = {"out": [rules()[1]]}
        self.refused(run_script(w), "no active pull_request rule")

    def test_the_rules_as_they_are_on_a_repository_with_none(self):
        w = ok_world(); w[RULES_Q] = {"out": [{"type": "deletion"}, {"type": "non_fast_forward"}]}
        self.refused(run_script(w), "no active pull_request rule")

    def test_allow_auto_merge_off(self):
        w = ok_world(); w["api repos/o/r"] = {"out": {"full_name": "o/r", "allow_auto_merge": False}}
        self.refused(run_script(w), "does not allow auto-merge")


class Checks(Base):
    def test_all_tests_red(self):
        w = ok_world(); w[TESTS_Q] = {"out": runs(run("all-tests", "completed", "failure", 40))}
        self.refused(run_script(w), "did not pass")

    def test_all_tests_pending(self):
        w = ok_world(); w[TESTS_Q] = {"out": runs(run("all-tests", "queued", None, 40))}
        self.refused(run_script(w), "has not finished")

    def test_all_tests_missing(self):
        w = ok_world(); w[TESTS_Q] = {"out": runs()}
        self.refused(run_script(w), "no run on the head")

    def test_a_newer_red_run_beats_an_older_green_one(self):
        w = ok_world(); w[TESTS_Q] = {"out": runs(run("all-tests", "completed", "success", 40), run("all-tests", "completed", "failure", 45))}
        self.refused(run_script(w), "did not pass")

    def test_a_run_from_another_app_counts_for_nothing(self):
        w = ok_world(); w[TESTS_Q] = {"out": runs(run("all-tests", "completed", "success", 40, app=999))}
        self.refused(run_script(w), "no run on the head")

    def test_a_run_on_another_head_counts_for_nothing(self):
        w = ok_world(); w[TESTS_Q] = {"out": runs(run("all-tests", "completed", "success", 40, head=OTHER))}
        self.refused(run_script(w), "no run on the head")

    def test_all_tests_from_another_workflow_event_or_pull_request(self):
        for over in ({"path": ".github/workflows/other.yml"}, {"event": "push"}, {"head_branch": "elsewhere"},
                     {"pull_requests": [{"number": 8, "base": {"ref": "main"}}]}, {"pull_requests": [{"number": 7, "base": {"ref": "dev"}}]}):
            w = ok_world(); w[wq(940)] = {"out": wrun(**over)}
            self.refused(run_script(w), "not from a run of .github/workflows/tests.yml")

    def test_a_full_page_of_check_runs_fails_closed(self):
        w = ok_world(); w[TESTS_Q] = {"out": {"total_count": 100, "check_runs": [run("all-tests", "completed", "success", 40)]}}
        self.failed_closed(run_script(w))


class Reviews(Base):
    def test_no_approval(self):
        w = ok_world(); w[REVIEWS_Q] = {"out": []}
        self.refused(run_script(w), "approving review")

    def test_head_moved_after_the_review(self):
        w = ok_world(); w[REVIEWS_Q] = {"out": [review("reviewer-bot[bot]", commit=OTHER)]}
        self.refused(run_script(w), "approving review")

    def test_a_later_change_request_by_the_same_reviewer_wins(self):
        w = ok_world(); w[REVIEWS_Q] = {"out": [review("reviewer-bot[bot]", id=60), review("reviewer-bot[bot]", "CHANGES_REQUESTED", id=61)]}
        self.refused(run_script(w), "requests changes")

    def test_another_reviewer_requesting_changes_blocks(self):
        w = ok_world(); w[REVIEWS_Q] = {"out": [review("reviewer-bot[bot]"), review("someone", "CHANGES_REQUESTED", id=62)]}
        self.refused(run_script(w), "requests changes")

    def test_a_dismissed_approval_does_not_count(self):
        w = ok_world(); w[REVIEWS_Q] = {"out": [review("reviewer-bot[bot]", id=60), review("reviewer-bot[bot]", "DISMISSED", id=61)]}
        self.refused(run_script(w), "approving review")

    def test_a_comment_after_an_approval_changes_nothing(self):
        w = ok_world(); w[REVIEWS_Q] = {"out": [review("reviewer-bot[bot]", id=60), review("reviewer-bot[bot]", "COMMENTED", id=61)]}
        self.assertTrue(run_script(w).enabled)

    def test_the_authors_own_approval_and_the_merge_apps_count_for_nothing(self):
        for who in ("author", OURS):
            w = ok_world(); w[REVIEWS_Q] = {"out": [review(who)]}
            self.refused(run_script(w), "approving review")

    def test_two_required_need_two(self):
        w = ok_world(); w[RULES_Q] = {"out": rules(approvals=2)}
        self.refused(run_script(w), "asks for 2")
        w[REVIEWS_Q] = {"out": [review("reviewer-bot[bot]"), review("second", id=61)]}
        self.assertTrue(run_script(w).enabled)

    def test_an_approval_from_before_the_last_base_change(self):
        w = ok_world()
        w[TIMELINE_Q] = {"out": [{"event": "base_ref_changed", "created_at": RETARGET}]}
        w[TESTS_Q] = {"out": runs(run("all-tests", "completed", "success", 40, at=LATER))}
        w[wq(940)] = {"out": wrun(created_at=LATER)}
        self.refused(run_script(w), "approving review")
        w[REVIEWS_Q] = {"out": [review("reviewer-bot[bot]", at=LATER)]}
        self.assertTrue(run_script(w).enabled)


class Reviewers(Base):
    def test_an_approval_by_a_login_on_the_list_arms(self):
        self.assertTrue(run_script(ok_world(), REVIEWER_LOGINS="reviewer-bot[bot]").enabled)

    def test_an_approval_by_a_login_not_on_the_list_does_not(self):
        w = ok_world(); w[REVIEWS_Q] = {"out": [review("drive-by-user")]}
        self.refused(run_script(w), "approving review")

    def test_github_actions_never_counts_even_when_listed(self):
        w = ok_world(); w[REVIEWS_Q] = {"out": [review("github-actions[bot]")]}
        self.refused(run_script(w, REVIEWER_LOGINS="github-actions[bot],reviewer-bot[bot]"), "approving review")
        self.refused(run_script(w, REVIEWER_LOGINS="github-actions[bot]"), "unset or empty")

    def test_an_empty_or_unset_list_refuses_everything(self):
        for v in ("", " , ", ","):
            self.refused(run_script(ok_world(), REVIEWER_LOGINS=v), "unset or empty")

    def test_an_entry_that_is_not_a_login_fails_closed(self):
        self.failed_closed(run_script(ok_world(), REVIEWER_LOGINS="reviewer-bot[bot], bad login"))


def no_approval_world(approved=True, **rule_over):
    """main as tools/ruleset/ruleset makes it: no approval required, the most-recent-push rule off. The reviewer App has approved the head (the job waits for it
    all the same); approved=False is a pull request with no review at all."""
    w = ok_world()
    over = dict(approvals=0, last_push=False)
    over.update(rule_over)
    w[RULES_Q] = {"out": rules(**over)}
    w[REVIEWS_Q] = {"out": [review(REVIEWER)] if approved else []}
    return w


class NoApproval(Base):
    """main requires 0 approving reviews, and the pull request merges once its required checks pass AND the reviewer App has approved this head. The ruleset is
    not this job's to change: it asks for no approval, and the job waits for one all the same, so that no pull request merges before its review."""

    def test_green_checks_and_the_reviewers_approval_of_the_head_switch_auto_merge_on(self):
        r = run_script(no_approval_world(), REVIEWER_LOGINS=REVIEWER)
        self.assertEqual(r.exit, 0, r.out)
        self.assertEqual(r.writes, ["app " + ENABLE])
        self.assertIn("approvals of this head | 1", r.summary)

    def test_green_checks_without_the_reviewers_approval_do_not_arm(self):
        # the pull request merged on green checks alone before this (GP-internal's `main` asks for no approval): now it waits for the review, whoever else is on it
        for reviews, why in (((), "waits for a listed reviewer's approval of this head"),
                             ((review(REVIEWER, commit=OTHER),), "waits for a listed reviewer's approval of this head"),
                             ((review("drive-by-user"),), "waits for a listed reviewer's approval of this head"),
                             ((review(REVIEWER, id=60), review(REVIEWER, "DISMISSED", id=61)), "waits for a listed reviewer's approval of this head"),
                             ((review("author"),), "waits for a listed reviewer's approval of this head"),
                             ((review(REVIEWER, "CHANGES_REQUESTED"),), "requests changes")):
            with self.subTest(reviews):
                w = no_approval_world(approved=False); w[REVIEWS_Q] = {"out": list(reviews)}
                r = run_script(w, REVIEWER_LOGINS=REVIEWER + ",author")
                self.refused(r, why)
                self.assertFalse(r.enabled)

    def test_with_no_reviewer_list_every_pull_request_waits_for_a_merge_by_hand(self):
        for value in ("", " , "):
            with self.subTest(value):
                r = run_script(no_approval_world(), REVIEWER_LOGINS=value)
                self.refused(r, "MERGE_REVIEWER_LOGINS is unset or empty, so no approval counts: it waits for a merge by hand")
                self.assertFalse(r.enabled)

    def test_the_most_recent_push_rule_on_is_safe_because_github_then_still_needs_one_approval(self):
        # With 0 approvals and the most-recent-push rule on, GitHub still asks for one approval of the latest push from anyone with write access
        # before it merges. That is stricter than this job, so the job may switch auto-merge on either way and GitHub holds the merge.
        for lp in (True, False):
            self.assertTrue(run_script(no_approval_world(last_push=lp), REVIEWER_LOGINS=REVIEWER).enabled)

    def test_a_change_to_the_merge_gate_is_named_and_waits_like_any_other_with_no_list(self):
        for names in ((".github/workflows/merge-by-policy.yml",), (".github/workflows/new.yml",), (".github/tests-to-run.sh",),
                      (".github/required-checks",), (".github/required-checks/main.txt",), (".github/required-checks.json",),
                      (".github/merge-by-policy/test_merge_by_policy.py",), (".GitHub/Workflows/tests.yml",),
                      ("plugins/x/a.ts", (".github/workflows/tests.yml", "ci/tests.yml")),
                      (".github/gitleaks.toml",), (".github/.gitleaksignore",), (".github/sorter/x.py",), (".github/tests-to-run.test.mjs",),
                      (".github/new-file",), ("install/test/run.sh",), ("install/test/clean-tree.test.sh",), ("Install/Test/Run.sh",),
                      ("install/test/lib.sh",), ("install/test/fixtures/key.txt",), ("install/test/other.test.sh",),
                      ((".github/gitleaks.toml", "docs/gitleaks.toml"),), (("install/test/run.sh", "install/test/old-run.sh"),)):
            with self.subTest(names):
                w = changing(*names)
                w[RULES_Q] = {"out": rules(approvals=0, last_push=False)}
                w[REVIEWS_Q] = {"out": [review(REVIEWER)]}
                r = run_script(w, REVIEWER_LOGINS="")
                self.refused(r, "MERGE_REVIEWER_LOGINS is unset or empty")
                self.assertIn("merge gate files changed | yes", r.summary)

    def gate_world(self, *reviews):
        w = changing(".github/workflows/tests.yml")
        w[RULES_Q] = {"out": rules(approvals=0, last_push=False)}
        w[REVIEWS_Q] = {"out": list(reviews)}
        return w

    def test_a_gate_change_merges_by_policy_once_a_listed_reviewer_approves_this_head(self):
        for names in ((".github/workflows/tests.yml",), (".github/workflows/merge-by-policy.yml",), ("install/test/run.sh",), ("plugins/x/a.ts", ".github/tests-to-run.sh")):
            with self.subTest(names):
                w = changing(*names)
                w[RULES_Q] = {"out": rules(approvals=0, last_push=False)}
                w[REVIEWS_Q] = {"out": [review(REVIEWER)]}
                r = run_script(w, REVIEWER_LOGINS=REVIEWER)
                self.assertTrue(r.enabled)
                self.assertIn("approvals of this head | 1", r.summary)

    def test_a_gate_change_waits_without_that_approval(self):
        for reviews, why in (((), "waits for a listed reviewer's approval of this head"),
                             ((review(REVIEWER, commit=OTHER),), "waits for a listed reviewer's approval of this head"),
                             ((review("drive-by-user"),), "waits for a listed reviewer's approval of this head"),
                             ((review(REVIEWER, id=60), review(REVIEWER, "DISMISSED", id=61)), "waits for a listed reviewer's approval of this head"),
                             ((review(REVIEWER, "CHANGES_REQUESTED"),), "requests changes")):
            with self.subTest(reviews):
                r = run_script(self.gate_world(*reviews), REVIEWER_LOGINS=REVIEWER)
                self.refused(r, why)
                self.assertFalse(r.enabled)

    def test_a_gate_change_approved_by_its_own_author_or_the_merge_app_does_not_count(self):
        w = self.gate_world(review("author"))
        self.refused(run_script(w, REVIEWER_LOGINS="author"), "waits for a listed reviewer's approval of this head")

    def test_an_ordinary_change_needs_the_same_one_approval_and_no_more(self):
        self.assertTrue(run_script(no_approval_world(), REVIEWER_LOGINS=REVIEWER).enabled)
        self.refused(run_script(no_approval_world(approved=False), REVIEWER_LOGINS=REVIEWER), "waits for a listed reviewer's approval of this head")
        w = no_approval_world(); w[REVIEWS_Q] = {"out": [review(REVIEWER), review("second-reviewer[bot]", id=61)]}
        self.assertTrue(run_script(w, REVIEWER_LOGINS=REVIEWER + ",second-reviewer[bot]").enabled)

    def test_a_gate_change_this_app_switched_on_is_switched_off(self):
        w = changing(".github/tests-to-run.sh")
        w[RULES_Q] = {"out": rules(approvals=0, last_push=False)}
        w[REVIEWS_Q] = {"out": []}
        w = with_pr(w, auto_merge=OUR_AUTO)
        self.assertEqual(run_script(w, REVIEWER_LOGINS=REVIEWER).writes, ["app " + DISABLE])
        # and any other pull request that this App switched on, when its approval is gone (a review dismissed) and a push comes: the same
        w = with_pr(no_approval_world(approved=False), auto_merge=OUR_AUTO)
        self.assertEqual(run_script(w, EVENT_ACTION="synchronize", REVIEWER_LOGINS=REVIEWER).writes, ["app " + DISABLE])

    def test_paths_next_to_the_gate_are_not_the_gate(self):
        for name in (".github-notes.md", "github/x.yml", "docs/.github/x.yml", "workflows/x.yml", "install/testing/x.sh",
                     "install/run.sh", "install/test.sh", "plugins/install/test/x.sh", "plugins/.gitleaksignore"):
            with self.subTest(name):
                w = changing(name)
                w[RULES_Q] = {"out": rules(approvals=0, last_push=False)}
                w[REVIEWS_Q] = {"out": [review(REVIEWER)]}
                r = run_script(w, REVIEWER_LOGINS=REVIEWER)
                self.assertTrue(r.enabled)
                self.assertNotIn("merge gate files changed", r.summary)

    def test_in_review_mode_a_gate_change_still_merges_on_its_approvals(self):
        self.assertTrue(run_script(changing(".github/workflows/tests.yml")).enabled)

    def test_an_approval_by_anyone_not_on_the_list_is_not_enough(self):
        w = no_approval_world(approved=False); w[REVIEWS_Q] = {"out": [review("drive-by-user"), review("author", id=61)]}
        self.refused(run_script(w, REVIEWER_LOGINS=REVIEWER), "waits for a listed reviewer's approval of this head")

    def test_a_request_for_changes_still_stops_it(self):
        w = no_approval_world(); w[REVIEWS_Q] = {"out": [review(REVIEWER, "CHANGES_REQUESTED")]}
        self.refused(run_script(w, REVIEWER_LOGINS=REVIEWER), "requests changes")
        w[REVIEWS_Q] = {"out": [review(REVIEWER, "CHANGES_REQUESTED", id=60), review(REVIEWER, id=61)]}
        self.assertTrue(run_script(w, REVIEWER_LOGINS=REVIEWER).enabled)

    def test_red_pending_or_missing_tests_refuse(self):
        for answer, why in ((runs(run("all-tests", "completed", "failure", 40)), "did not pass"),
                            (runs(run("all-tests", "in_progress", None, 40)), "has not finished"),
                            (runs(), "no run on the head")):
            w = no_approval_world(); w[TESTS_Q] = {"out": answer}
            self.refused(run_script(w, REVIEWER_LOGINS=REVIEWER), why)

    def test_the_ruleset_must_still_hold_the_rest(self):
        for over, why in (({"owners": False}, "code owner"), ({"dismiss": False}, "dismiss stale approvals"),
                          ({"checks": ()}, "do not include all-tests"), ({"checks": (("all-tests", 1234),)}, "do not include all-tests"),
                          ({"checks": (("all-tests", 15368), ("lint", None))}, "not pinned to an app")):
            self.refused(run_script(no_approval_world(**over), REVIEWER_LOGINS=REVIEWER), why)

    def test_allow_auto_merge_off_refuses(self):
        w = no_approval_world(); w["api repos/o/r"] = {"out": {"full_name": "o/r", "allow_auto_merge": False}}
        self.refused(run_script(w, REVIEWER_LOGINS=REVIEWER), "does not allow auto-merge")

    def test_codeowners_paths_still_wait(self):
        for path in (".github/CODEOWNERS", "docs/owned/x.md", "CODEOWNERS"):
            w = changing("plugins/x/a.ts", path)
            w[RULES_Q] = {"out": rules(approvals=0, last_push=False)}
            w[REVIEWS_Q] = {"out": []}
            self.refused(run_script(w, REVIEWER_LOGINS=REVIEWER), "CODEOWNERS")

    def test_hold_title_label_and_draft_still_stop_it(self):
        self.refused(run_script(with_pr(no_approval_world(), title="HOLD: x"), REVIEWER_LOGINS=REVIEWER), "held")
        self.refused(run_script(no_approval_world(), PR_TITLE="hold: wait", REVIEWER_LOGINS=REVIEWER), "held")
        self.refused(run_script(with_pr(no_approval_world(), labels=[{"name": "hold"}]), REVIEWER_LOGINS=REVIEWER), "held")
        self.refused(run_script(with_pr(no_approval_world(), draft=True), REVIEWER_LOGINS=REVIEWER), "draft")
        r = run_script(with_pr(no_approval_world(), title="HOLD: x", auto_merge=OUR_AUTO), REVIEWER_LOGINS=REVIEWER)
        self.assertEqual(r.writes, ["app " + DISABLE])

    def test_a_reviewer_list_entry_that_is_not_a_login_still_fails_closed(self):
        self.failed_closed(run_script(no_approval_world(), REVIEWER_LOGINS="reviewer-bot[bot], bad login"))


class NoMergeAttemptWithoutAnApproval(Base):
    """Whatever main's ruleset asks for (none, or one), nothing is switched on or merged before a listed reviewer's approval of this head; the release bump, which the merge App opens, included."""

    def test_no_attempt_in_either_mode_until_the_reviewer_approves_the_head(self):
        for n, last in ((0, False), (1, True)):
            for author in ("author", OURS):
                for reviews, armed in (((), False), ((review(OURS),), False), ((review(REVIEWER, commit=OTHER),), False), ((review(REVIEWER),), True)):
                    with self.subTest(approvals=n, author=author, reviews=reviews):
                        w = ok_world()
                        w[RULES_Q] = {"out": rules(approvals=n, last_push=last)}
                        w[PR_Q]["out"]["user"]["login"] = author
                        w[REVIEWS_Q] = {"out": list(reviews)}
                        r = run_script(w, REVIEWER_LOGINS=REVIEWER + "," + OURS)
                        self.assertEqual(r.exit, 0, r.out)
                        self.assertEqual(r.writes, ["app " + ENABLE] if armed else [], r.out)


class Push(Base):
    """A push (synchronize) switches off this App's auto-merge before anything else is read or judged."""

    def test_a_push_switches_this_apps_auto_merge_off_first_then_back_on_when_the_head_qualifies(self):
        w = no_approval_world(); w[PR_Q] = [{"out": pr(auto_merge=OUR_AUTO)}, {"out": pr()}]
        w[GRAPHQL] = {"out": history(ON_BY_US, OFF_BY_US)}
        r = run_script(w, EVENT_ACTION="synchronize", REVIEWER_LOGINS=REVIEWER)
        self.assertEqual(r.exit, 0, r.out)
        self.assertEqual(r.calls[:2], ["read " + PR_Q, "app " + DISABLE])
        self.assertEqual(r.writes, ["app " + DISABLE, "app " + ENABLE])

    def test_a_push_whose_head_does_not_qualify_leaves_it_off(self):
        w = no_approval_world(); w[PR_Q] = {"out": pr(auto_merge=OUR_AUTO)}
        w[TESTS_Q] = {"out": runs(run("all-tests", "in_progress", None, 40))}
        r = run_script(w, EVENT_ACTION="synchronize", REVIEWER_LOGINS=REVIEWER)
        self.assertEqual(r.writes, ["app " + DISABLE])
        self.assertIn("has not finished", r.summary)

    def test_a_push_to_a_gate_file_leaves_it_off(self):
        w = changing(".github/workflows/tests.yml")
        w[RULES_Q] = {"out": rules(approvals=0, last_push=False)}
        w[REVIEWS_Q] = {"out": []}
        w = with_pr(w, auto_merge=OUR_AUTO)
        r = run_script(w, EVENT_ACTION="synchronize", REVIEWER_LOGINS=REVIEWER)
        self.assertEqual(r.writes, ["app " + DISABLE])
        self.assertIn("waits for a listed reviewer's approval of this head", r.summary)
        self.assertIn("merge gate files changed | yes", r.summary)

    def test_a_push_already_overtaken_by_a_newer_one_still_switches_off(self):
        r = run_script(with_pr(no_approval_world(), auto_merge=OUR_AUTO), EVENT_ACTION="synchronize", HEAD_SHA=OTHER, REVIEWER_LOGINS=REVIEWER)
        self.assertEqual(r.writes, ["app " + DISABLE])

    def test_a_push_leaves_a_persons_auto_merge_alone(self):
        r = run_script(with_pr(no_approval_world(), auto_merge=THEIR_AUTO), EVENT_ACTION="synchronize", REVIEWER_LOGINS=REVIEWER)
        self.assertEqual(r.writes, [])
        self.assertIn("already on", r.summary)

    def test_other_events_do_not_switch_off_first(self):
        for action in ("opened", "edited", "labeled", "reopened"):
            with self.subTest(action):
                r = run_script(with_pr(no_approval_world(), auto_merge=OUR_AUTO), EVENT_ACTION=action, REVIEWER_LOGINS=REVIEWER)
                self.assertEqual(r.writes, [])
                self.assertIn("already on", r.summary)
        r = run_script(with_pr(no_approval_world(), auto_merge=OUR_AUTO), EVENT_NAME="workflow_run", EVENT_ACTION="synchronize", HEAD_SHA="", PR_TITLE="", REVIEWER_LOGINS=REVIEWER)
        self.assertEqual(r.writes, [])

    def test_the_event_action_reaches_the_script(self):
        self.assertIn("          EVENT_ACTION: ${{ github.event.action }}\n", RAW)


class Refusals(Base):
    def test_a_root_or_docs_codeowners_file(self):
        for path in ("CODEOWNERS", "docs/CODEOWNERS", "Docs/codeowners"):
            self.refused(run_script(changing("plugins/x/a.ts", path)), "CODEOWNERS file")

    def test_codeowners_itself(self):
        self.refused(run_script(changing("plugins/x/a.ts", ".github/CODEOWNERS")), "CODEOWNERS path")

    def test_codeowners_in_another_case(self):
        self.refused(run_script(changing(".github/codeowners")), "CODEOWNERS path")

    def test_an_owned_folder(self):
        self.refused(run_script(changing("docs/owned/x.md")), "CODEOWNERS path")

    def test_an_owned_path_hidden_as_a_rename_source(self):
        self.refused(run_script(changing((".github/CODEOWNERS", ".github/OWNERS")) ), "CODEOWNERS path")

    def test_a_codeowners_line_it_cannot_read_fails_closed(self):
        w = ok_world()
        w[CO_Q] = {"out": {"type": "file", "encoding": "base64", "content": base64.b64encode(b"*.js @owner\n").decode()}}
        self.failed_closed(run_script(w))

    def test_a_hold_title_in_the_event_switches_off_whoever_switched_on(self):
        r = run_script(with_pr(ok_world(), auto_merge=THEIR_AUTO), PR_TITLE="  hold: wait")
        self.assertEqual(r.writes, ["app " + DISABLE])

    def test_a_hold_title_read_live_with_auto_merge_off(self):
        self.refused(run_script(with_pr(ok_world(), title="HOLD: x")), "held")

    def test_the_hold_label(self):
        self.refused(run_script(with_pr(ok_world(), labels=[{"name": " Hold "}])), "held")

    def test_hold_later_in_the_title_does_not_hold(self):
        self.assertTrue(run_script(with_pr(ok_world(), title="Fix the HOLD: button"), PR_TITLE="Fix the HOLD: button").enabled)

    def test_a_draft(self):
        self.refused(run_script(with_pr(ok_world(), draft=True)), "draft")

    def test_a_draft_whose_auto_merge_this_app_switched_on_is_switched_off(self):
        r = run_script(with_pr(ok_world(), draft=True, auto_merge=OUR_AUTO))
        self.assertEqual(r.writes, ["app " + DISABLE])

    def test_another_base(self):
        self.refused(run_script(with_pr(ok_world(), base={"ref": "dev", "sha": BASE})), "target main")

    def test_a_fork_and_a_deleted_fork(self):
        self.refused(run_script(with_pr(ok_world(), head={"sha": HEAD, "ref": "feature", "repo": {"full_name": "x/r"}})), "fork")
        self.refused(run_script(with_pr(ok_world(), head={"sha": HEAD, "ref": "feature", "repo": None})), "fork")

    def test_a_merge_conflict(self):
        self.refused(run_script(with_pr(ok_world(), mergeable_state="dirty")), "conflict")

    def test_a_file_list_that_does_not_match_the_count(self):
        self.refused(run_script(with_pr(ok_world(), changed_files=2)), "does not match")

    def test_a_symlink_at_the_head(self):
        w = ok_world(); w["_modes"] = {HEAD: {"plugins/x/src/plan.ts": ["blob", "120000"]}}
        self.refused(run_script(w), "symlink")

    def test_a_submodule_at_the_base(self):
        w = ok_world(); w["_modes"] = {BASE: {"plugins/x/src/plan.ts": ["commit", "160000"]}}
        self.refused(run_script(w), "symlink")

    def test_a_head_that_moved_while_the_job_read_it(self):
        w = ok_world(); w[PR_Q] = [{"out": pr()}, {"out": pr(head={"sha": OTHER, "ref": "feature", "repo": {"full_name": "o/r"}})}]
        r = run_script(w)
        self.assertEqual(r.writes, [])
        self.assertIn("head moved", r.summary)

    def test_an_event_whose_head_is_no_longer_the_pull_requests(self):
        r = run_script(ok_world(), HEAD_SHA=OTHER)
        self.assertEqual(r.writes, [])
        self.assertIn("no longer the one of this event", r.summary)

    def test_a_hold_that_appears_just_before_the_switch_on(self):
        w = ok_world(); w[PR_Q] = [{"out": pr()}, {"out": pr(title="HOLD: wait")}]
        r = run_script(w)
        self.assertEqual(r.writes, [])

    def test_a_hold_label_that_appears_just_before_the_switch_on(self):
        w = ok_world(); w[PR_Q] = [{"out": pr()}, {"out": pr(labels=[{"name": "hold"}])}]
        r = run_script(w)
        self.assertEqual(r.writes, [])
        self.assertIn("held while this job read it", r.summary)

    def test_an_api_error_fails_closed(self):
        w = ok_world(); w[RULES_Q] = {"exit": 1}
        self.failed_closed(run_script(w))

    def test_a_pull_request_answer_with_no_auto_merge_field_fails_closed(self):
        p = pr(); del p["auto_merge"]
        w = ok_world(); w[PR_Q] = {"out": p}
        self.failed_closed(run_script(w))


PR50, PR51 = ("https://github.com/o/r/pull/%d" % n for n in (50, 51))
ASK = "0123456789abcdef" * 2
# Lines that count and that nobody can read, or that name something the answer does not
COUNTS = ["Merge after: the release is good", "Merge after:", "- Merge after: " + PR50, "**Merge after:** " + PR50, "Merge after " + PR50,
          "Merges after: " + PR50, "merge after #50", "MERGE_AFTER: x", "Merge  after: " + PR51,
          "- [x] Merge after: " + PR50, "Merge after PR: " + PR50, "Merge after - " + PR50, "Merge after [#50](%s)" % PR50, "| 1 | Merge after: %s |" % PR50, "| Merge after | %s |" % PR50,
          "\u200bMerge after: " + PR50, "Merge\u200b after: " + PR50, "<b>Merge after:</b> " + PR50, "Merge after \u2014 the other half", "## Merge after",
          "Note: Merge after: " + PR50, "Merged after: " + PR50, "Merge only after " + PR50, "Merge after website PR 12"]
FAKE_ANSWER_GH = r'''#!/bin/bash
echo "$*" >>"$FAKE_DIR/calls"
if [ -s "$FAKE_DIR/refuse" ] && [[ "$*" == *"$(cat "$FAKE_DIR/refuse")"* ]]; then echo "::error::boom" >&2; exit 1; fi
case "$*" in
  "api repos/o/r/pulls/7") cat "$FAKE_DIR/pull" ;;
  "api repos/o/r/commits/$HEAD_SHA/status?per_page=100") cat "$FAKE_DIR/statuses" ;;
  "api --method POST repos/o/r/statuses/$HEAD_SHA --input -") tr -d '\n' >>"$FAKE_DIR/posts"; echo >>"$FAKE_DIR/posts" ;;
  "api repos/o/r/actions/workflows/merge-by-policy.yml --jq .state") cat "$FAKE_DIR/state" ;;
  "workflow run merge-by-policy.yml --ref main -f pr=7 -f head=$HEAD_SHA") if grep -q ^disabled "$FAKE_DIR/state"; then echo "HTTP 422: Cannot trigger a 'workflow_dispatch' on a disabled workflow" >&2; exit 1; fi ;;
  *) echo "unexpected gh call: $*" >&2; exit 99 ;;
esac
'''
FAKE_CURL = r'''#!/bin/bash
printf '%s\n' "$@" >"$FAKE_DIR/curl"
cat "$FAKE_DIR/answer"
printf '\n%s' "$(cat "$FAKE_DIR/code")"
'''
WOKEN = "workflow run merge-by-policy.yml --ref main -f pr=7 -f head=" + HEAD


def found(n, there=False, **over):
    d = {"line": "https://github.com/o/r/pull/%d" % n, "check": "waits until: r#%d has merged" % n, "there": there, "off": False,
         "says": "it has merged" if there else ""}
    d.update(over)
    return d


def answer(body="", lines=(), have=None, pull=None, url="https://github.com/o/r/pull/7", reply=None, code="200", refuse="", state="active", **env):
    """One run of merge-after.yml: how it ended, its calls, what it wrote in its order, and the head's statuses after it."""
    d = tempfile.mkdtemp(prefix="ma-")
    try:
        os.mkdir(os.path.join(d, "bin"))
        table = {"pull": json.dumps(dict(pr(body=body), **(pull or {}))), "statuses": json.dumps(statuses(have or {}, url)), "code": code, "refuse": refuse, "state": state + "\n",
                 "answer": json.dumps({"pr": 7, "head": HEAD, "found": list(lines)}) if reply is None else reply,
                 "bin/gh": FAKE_ANSWER_GH, "bin/curl": FAKE_CURL, "calls": "", "posts": "", "curl": "", "summary": ""}
        for name, text in table.items():
            with open(os.path.join(d, name), "w") as f:
                f.write(text)
        for name in ("gh", "curl"):
            os.chmod(os.path.join(d, "bin", name), stat.S_IRWXU)
        e = {"PATH": os.path.join(d, "bin") + ":" + os.path.dirname(sys.executable) + ":/usr/bin:/bin", "HOME": d, "LC_ALL": "C.UTF-8", "FAKE_DIR": d,
             "GITHUB_STEP_SUMMARY": os.path.join(d, "summary"), "GH_TOKEN": "not-a-token", "GH_REPO": "o/r", "PR_NUMBER": "7", "HEAD_SHA": HEAD,
             "ASK": ASK, "ANSWERS": "https://answers.test"}
        e.update(env)
        p = subprocess.run(["bash", "-e", "-c", ANSWER], env=e, capture_output=True, text=True)
        r = Result(p.returncode, read(os.path.join(d, "calls")).splitlines(), read(os.path.join(d, "summary")), p.stdout + p.stderr)
        r.posts = [json.loads(l) for l in read(os.path.join(d, "posts")).splitlines()]
        r.curl = read(os.path.join(d, "curl")).splitlines()
        r.after = dict(have or {})
        r.after.update({x["context"]: (x["state"], x["description"]) for x in r.posts})
        return r
    finally:
        shutil.rmtree(d, ignore_errors=True)


class WaitsForWhatIsNotThereYet(Base):
    WAITS = "the description says what the pull request still waits for"

    def arms(self, body, have=None, world=ok_world):
        """Whether the merge job arms this pull request, which is green and approved; one that is armed already is switched off to match."""
        def go(auto):
            w = with_pr(world(), body=body, auto_merge=auto)
            w[STATUS_Q] = {"out": statuses(have or {})}
            return run_script(w, EVENT_NAME="workflow_dispatch", EVENT_ACTION="", HEAD_SHA="", PR_TITLE="")
        off, ours, theirs = go(None), go(OUR_AUTO), go(THEIR_AUTO)
        self.assertEqual([off.exit, ours.exit, theirs.exit], [0, 0, 0], off.out + ours.out + theirs.out)
        if off.enabled:
            self.assertEqual([off.writes, ours.writes, theirs.writes], [["app " + ENABLE], [], []])
        else:
            self.assertEqual([off.writes, ours.writes, theirs.writes], [[], ["app " + DISABLE], ["app " + DISABLE]])
            self.assertIn("nothing done: " + self.WAITS, off.summary)
            self.assertIn("auto-merge switched off: " + self.WAITS, theirs.summary)
        return off.enabled

    def test_from_the_edit_that_brings_the_line_to_the_merge_nobody_does_anything(self):
        body = "What changes.\n\nMerge after: %s\nMerge after: %s" % (PR50, PR51)
        self.assertFalse(self.arms(body))
        first = answer(body, [found(50), found(51)])
        self.assertEqual(first.exit, 0, first.out)
        self.assertEqual({x["target_url"] for x in first.posts}, {"https://github.com/o/r/pull/7"})
        self.assertEqual([(x["context"], x["state"]) for x in first.posts],
                         [("linear-refs", "pending"), ("waits until: r#50 has merged", "pending"), ("waits until: r#51 has merged", "pending")])
        self.assertEqual(first.calls[-1], WOKEN)
        self.assertFalse(self.arms(body, first.after))
        second = answer(body, [found(50, True), found(51)], first.after)
        self.assertEqual([(x["context"], x["state"], x["description"]) for x in second.posts],
                         [("linear-refs", "pending", "waits until r#51 has merged"), ("waits until: r#50 has merged", "success", "it has merged")])
        self.assertFalse(self.arms(body, second.after))
        # the one that holds the merge closes last, and the run wakes the merge job, which arms the pull request
        third = answer(body, [found(50, True), found(51, True)], second.after)
        self.assertEqual([(x["context"], x["state"]) for x in third.posts], [("waits until: r#51 has merged", "success"), ("linear-refs", "success")])
        self.assertEqual(third.calls[-1], WOKEN)
        self.assertTrue(self.arms(body, third.after))
        fourth = answer(body, [found(50, True), found(51, True)], third.after)
        self.assertEqual([fourth.posts, fourth.calls[-1]], [[], WOKEN])
        # the same words that another pull request at this commit, or nobody, put its name to are written again
        for url in ("https://github.com/o/r/pull/17", None):
            again = answer(body, [found(50, True), found(51, True)], third.after, url=url)
            self.assertEqual([len(again.posts), {x["target_url"] for x in again.posts}], [3, {"https://github.com/o/r/pull/7"}])
        # with no required approval in the ruleset, as this repository is set up, it is the same
        for have, want in ((third.after, True), (second.after, False)):
            w = with_pr(no_approval_world(), body=body)
            w[STATUS_Q] = {"out": statuses(have)}
            self.assertEqual(run_script(w, REVIEWER_LOGINS=REVIEWER).enabled, want)

    def test_with_the_merge_job_switched_off_the_checks_are_written_and_no_job_is_started(self):
        body = "Merge after: " + PR50
        for state in ("disabled_manually", "disabled_inactivity"):
            for there, want in ((False, "pending"), (True, "success")):
                with self.subTest(state=state, there=there):
                    r = answer(body, [found(50, there)], state=state)
                    self.assertEqual([r.exit, r.after["linear-refs"][0], WOKEN in r.calls], [0, want, False], r.out)
                    self.assertIn("the merge job is switched off, so none was started", r.summary)
        # a state that can't be read, or a deleted job, is a failure that is seen, after the checks were written
        for over in ({"refuse": "actions/workflows"}, {"state": "deleted", "refuse": "workflow run"}):
            with self.subTest(over):
                r = answer(body, [found(50, True)], **over)
                self.assertEqual([r.exit, r.after["linear-refs"][0]], [1, "success"], r.out)

    def test_a_closed_check_speaks_of_the_lines_it_was_written_for_alone(self):
        body = "Merge after: " + PR50
        have = answer(body, [found(50, True)]).after
        self.assertTrue(self.arms(body, have))
        self.assertTrue(self.arms("More words.\n\n  %s  \r\nAnd more." % body, have))
        self.assertFalse(self.arms(body + "\nMerge after: " + PR51, have))
        self.assertFalse(self.arms("Merge after: " + PR51, have))
        self.assertFalse(self.arms(body))  # a new head has no status yet
        self.assertTrue(self.arms("What changes.", have))
        self.assertTrue(self.arms(None))
        for state in ("pending", "failure", "error"):
            self.assertFalse(self.arms("What changes.", {"linear-refs": (state, None)}), state)
        self.assertFalse(self.arms(body, {"linear-refs": ("success", None)}))
        self.assertTrue(self.arms("What changes.", {"waits until: x": ("pending", None), "other": ("failure", None)}))

    def test_a_line_nobody_can_read_or_that_the_answer_does_not_name_keeps_it_open(self):
        for line in COUNTS:
            with self.subTest(line):
                r = answer("x\n" + line, [found(50, True)])
                self.assertEqual(r.after["linear-refs"], ("pending", "a `Merge after:` line is new or cannot be read: write it alone on its line, as `Merge after: <address of the pull request>`, or take it out"))
                self.assertFalse(self.arms("x\n" + line, r.after))
        for line in ("We merge after lunch.", "merge after the release: it is safe", "Merge after-hours only.", "merge afterwards: x", "Merged: after 3", "It says Merge after: in a sentence"):
            with self.subTest(line):
                r = answer(line)
                self.assertEqual([r.exit, r.posts, r.calls[-1]], [0, [], WOKEN])
                self.assertTrue(self.arms(line))

    def test_a_long_text_made_to_be_slow_to_read_ends_at_once(self):
        reader = re.search(r"( *)def waits_of[\s\S]*?(?= *def mark)", ANSWER)
        run = "import re, sys\n" + "\n".join(l[len(reader[1]):] for l in reader[0].split("\n")) + "\nwaits_of(sys.stdin.read())\n"
        for part in ("&#1;", "&1;", "&nbsp;", "<a>", "[x]", "- "):
            with self.subTest(part):
                text = part * 8000 + "z\nmerge after" + part * 8000 + "z"
                subprocess.run([sys.executable, "-c", run], input=text, text=True, check=True, timeout=10)

    def test_a_new_head_waits_for_what_the_last_one_was_left_waiting_for(self):
        def at(minute, state="PENDING", n=7, repo="o/r"):
            return {"state": state, "targetUrl": "https://github.com/%s/pull/%d" % (repo, n), "createdAt": "2026-11-10T09:%02d:00Z" % minute}
        # the line stands in no description, and the head has no status yet
        for name, pages, want, *gone in (
                ("nothing was ever written", [earlier(None, None)], True),
                ("the last head was left waiting", [earlier(at(1), None)], False),
                ("two pushes in a row", [earlier(at(1), None, None)], False),
                ("a force push took it away", [earlier(None, forced=[OTHER])], False, {OTHER: [lost(at(1))]}),
                ("a push with no status, and a force push took both away", [earlier(None, forced=[OTHER])], False, {OTHER: [lost(at(1), None)]}),
                ("the same, on an older page", [earlier(None, forced=[OTHER])], False, {OTHER: [lost(None, before="MQ=="), lost(at(1))]}),
                ("two force pushes", [earlier(None, forced=[OTHER, BASE])], False, {OTHER: [lost(at(1))], BASE: [lost(None)]}),
                ("it closed, and a force push took that away", [earlier(None, forced=[OTHER])], True, {OTHER: [lost(at(1), at(2, "SUCCESS"))]}),
                ("a head that is on main by now", [earlier(None, forced=[OTHER])], True, {OTHER: [lost()]}),
                ("on an older page", [earlier(None, before="MQ=="), earlier(at(1))], False),
                ("everything was there", [earlier(at(1), at(2, "SUCCESS"), None)], True),
                ("it closed on the older one later", [earlier(at(3, "SUCCESS"), at(2), None)], True),
                ("open again since", [earlier(at(1, "SUCCESS"), at(2), None)], False),
                ("both in one second", [earlier(at(1), at(1, "SUCCESS"), None)], False),
                ("a failure is no `it is there`", [earlier(at(1, "FAILURE"), None)], False),
                ("another pull request's, on a commit they share", [earlier(at(1, n=17), at(2, n=77), at(3, repo="x/r"), None)], True)):
            with self.subTest(name):
                def world():
                    w = ok_world()
                    w[EARLIER] = [{"out": x} for x in pages]
                    for head, those in (gone[0] if gone else {}).items():
                        w["lost " + head] = [{"out": x} for x in those]
                    return w
                self.assertEqual(self.arms("What changes.", world=world), want)
        # a status on the head itself is newer than any before it
        def left():
            w = ok_world()
            w[EARLIER] = {"out": earlier(at(1), None)}
            return w
        self.assertTrue(self.arms("What changes.", answer("", [found(50, True)]).after, left))
        # what cannot be read whole is never "nothing was open"
        more = earlier(None)
        more["data"]["repository"]["pullRequest"]["forced"]["pageInfo"]["hasPreviousPage"] = True
        for bad in ({}, {"data": {"repository": {"pullRequest": None}}}, earlier(), more, earlier(None, before="x y"), earlier(None, before="MQ=="), earlier({"state": "PENDING"}),
                    earlier(dict(at(1), createdAt=None)), earlier(None, forced=[None]), earlier(None, forced=["main"])):
            w = ok_world(); w[EARLIER] = {"out": bad}
            self.failed_closed(run_script(w))
        w = ok_world(); w[EARLIER] = {"exit": 1}
        self.failed_closed(run_script(w))
        for bad in ({"out": {"data": {"repository": {"ref": {"compare": None}}}}}, {"out": lost(None, before="MQ==")}, {"exit": 1}):
            w = ok_world(); w[EARLIER] = {"out": earlier(None, forced=[OTHER])}; w["lost " + OTHER] = bad
            self.failed_closed(run_script(w))

    def test_a_line_that_comes_while_the_job_reads(self):
        for auto, want in ((None, []), (THEIR_AUTO, ["app " + DISABLE])):
            w = ok_world()
            w[PR_Q] = [{"out": pr()}, {"out": pr(body="Merge after: " + PR50, auto_merge=auto)}]
            r = run_script(w)
            self.assertEqual([r.exit, r.writes], [0, want], r.out)
            self.assertIn("nothing is armed", r.summary)

    def test_statuses_that_cannot_be_read_fail_closed(self):
        for out in ({}, [], {"total_count": 101, "statuses": []}, {"total_count": 1, "statuses": [{"context": "linear-refs"}]}, "x"):
            w = ok_world(); w[STATUS_Q] = {"out": out}
            self.failed_closed(run_script(w))
        w = ok_world(); w[STATUS_Q] = {"exit": 1}
        self.failed_closed(run_script(w))
        self.failed_closed(run_script(with_pr(ok_world(), body=3)))

    def test_after_a_failure_what_may_wait_is_switched_off_whoever_switched_it_on(self):
        run_it = FailSafe.failsafe
        for body in ("x\nMerge after: " + PR50, "**merge** _after_: x"):
            self.assertEqual(run_it(self, pr(auto_merge=THEIR_AUTO, body=body)).writes, ["app " + DISABLE])
        for body in (None, "A merge.\nThe day after."):
            self.assertEqual(run_it(self, pr(auto_merge=THEIR_AUTO, body=body)).writes, [])


class TheRunThatWritesTheOpenChecks(Base):
    def test_it_asks_with_its_question_alone(self):
        r = answer()
        self.assertEqual(r.curl[-3:], ["--data", '{"ask": "%s"}' % ASK, "https://answers.test/ci/merge-after"])
        self.assertEqual(r.curl[0], "-q")
        self.assertFalse([a for a in r.curl if a == "--location" or re.match(r"-[A-Za-z]*L", a)])

    def test_a_line_taken_off_is_closed_with_its_reason_and_one_that_left_the_text_stays_open(self):
        off = answer("", [found(50, off=True, says="taken off: both halves are safe alone")])
        self.assertEqual(off.after["waits until: r#50 has merged"], ("success", "taken off: both halves are safe alone"))
        self.assertEqual(off.after["linear-refs"][0], "success")
        left = answer("", [found(50, says="its line left the text \u2013 " + "and nobody said why " * 20)]).after
        state, says = left["waits until: r#50 has merged"]
        self.assertTrue(state == "pending" and len(says) <= 140 and says.endswith("...") and says.isascii(), says)
        self.assertEqual(left["linear-refs"][0], "pending")

    def test_what_is_no_answer_for_this_head_writes_nothing_and_wakes_nobody(self):
        good = {"pr": 7, "head": HEAD, "found": [found(50, True)]}
        one = [found(50, True)]
        for name, args in (
                ("not our question", dict(code="404")), ("a redirect", dict(code="302")), ("an error page", dict(reply="<html>")), ("a list", dict(reply="[]")),
                ("another pull request", dict(reply=json.dumps(dict(good, pr=8)))), ("another head", dict(reply=json.dumps(dict(good, head=OTHER)))),
                ("no lines", dict(reply=json.dumps({"pr": 7, "head": HEAD}))), ("too many lines", dict(lines=[found(i) for i in range(1, 92)])),
                ("a name twice", dict(lines=[found(50), found(50, True)])), ("a word for yes", dict(lines=[found(50, "yes")])),
                ("the check of all", dict(lines=[found(50, True, check="linear-refs")])), ("another check", dict(lines=[found(50, True, check="all-tests")])),
                ("two lines", dict(lines=[found(50, True, check="waits until: x\n::error::y")])), ("no text", dict(lines=[found(50, says=None)])),
                ("no pull request", dict(lines=one, refuse="pulls/7")), ("no statuses", dict(lines=one, refuse="/status?")),
                ("no head", dict(lines=one, pull={"head": None})), ("a bad question", dict(ASK=ASK + '"')), ("a bad number", dict(PR_NUMBER="7; id")),
                ("a bad address", dict(ANSWERS="https://answers.test/x?y=")), ("no address", dict(ANSWERS=""))):
            with self.subTest(name):
                r = answer("Merge after: " + PR50, **args)
                self.assertEqual([r.exit, r.posts, WOKEN in r.calls], [1, [], False], r.out)
                self.assertIn("FAILED: ", r.summary)
                for l in r.out.splitlines():
                    self.assertTrue(not l.startswith("::") or l.startswith("::error title=merge-after::"), l)

    def test_closed_or_moved_gets_nothing_and_a_write_that_fails_is_red(self):
        for pull in ({"state": "closed"}, {"head": {"sha": OTHER}}):
            r = answer("", [found(50, True)], pull=pull)
            self.assertEqual([r.exit, r.posts, WOKEN in r.calls], [0, [], False], r.out)
        r = answer("", [found(50, True)], refuse="--method POST")
        self.assertEqual([r.exit, WOKEN in r.calls], [1, False])
        self.assertEqual(answer(refuse="workflow run").exit, 1)

    def test_its_shape(self):
        text = code(AFTER)
        on = text[text.index("\non:\n"):text.index("\npermissions: {}\n")]
        self.assertEqual(re.findall(r"(?m)^  ([a-z_]+):$", on), ["workflow_dispatch"])
        self.assertEqual(re.findall(r"(?m)^      ([a-z]+):$", on), ["pr", "head", "ask"])
        self.assertIn("\n    if: github.ref == 'refs/heads/main' && vars.MERGE_AFTER_URL != ''\n", text)
        self.assertEqual(re.findall(r"(?m)^      ([a-z-]+): (read|write)$", text), [("actions", "write"), ("pull-requests", "read"), ("statuses", "write")])
        self.assertIn("\n" + HOSTED_RUNS_ON + "\n", text)
        self.assertIn("cancel-in-progress: false", text)
        self.assertNotIn("${{", ANSWER)
        for word in ("secrets", "environment:", " uses:", "schedule", "pull_request", "id-token", "checkout", '"merge"', "disable-auto"):
            self.assertNotIn(word, text)

    def test_both_files_read_the_same_lines_and_make_the_same_mark(self):
        a, b = (re.search(r"def waits_of[\s\S]*?hexdigest\(\)\[:12\]\n", x).group(0) for x in (ANSWER, SCRIPT))
        self.assertIn("def mark(lines):", a)
        self.assertEqual(a, b)


class Retarget(Base):
    def test_the_retarget_event_switches_off_and_reads_nothing_else(self):
        r = run_script(with_pr(ok_world(), auto_merge=THEIR_AUTO), BASE_CHANGED="true")
        self.assertEqual(r.writes, ["app " + DISABLE])
        self.assertEqual([c for c in r.calls if " api " in c], ["read " + PR_Q])

    def test_green_checks_from_before_the_retarget_are_refused(self):
        w = ok_world(); w[TIMELINE_Q] = {"out": [{"event": "base_ref_changed", "created_at": RETARGET}]}
        self.refused(run_script(w), "before the pull request was opened or before its last base change")

    def test_a_head_shared_with_another_open_pull_request(self):
        w = ok_world(); w[HEADPRS_Q] = {"out": [{"number": 7, "state": "open"}, {"number": 8, "state": "open"}]}
        self.refused(run_script(w), "another open pull request")

    def test_a_closed_pull_request_from_the_same_branch_at_this_head(self):
        w = ok_world(); w[SIBS_Q] = {"out": [{"number": 7, "state": "open", "head": {"sha": HEAD}}, {"number": 5, "state": "closed", "head": {"sha": HEAD}}]}
        self.refused(run_script(w), "another pull request from this branch")

    def test_checks_from_before_the_opening(self):
        w = ok_world(); w[PR_Q] = {"out": pr(created_at=LATER)}
        self.refused(run_script(w), "before the pull request was opened")


class ReArm(Base):
    def test_off_by_github_is_switched_back_on(self):
        w = ok_world(); w[GRAPHQL] = {"out": history(ON_BY_US, OFF_BY_GITHUB)}
        self.assertTrue(run_script(w, EVENT_NAME="workflow_run", HEAD_SHA="", PR_TITLE="").enabled)

    def test_off_by_this_app_is_switched_back_on(self):
        w = ok_world(); w[GRAPHQL] = {"out": history(ON_BY_US, OFF_BY_US)}
        self.assertTrue(run_script(w).enabled)

    def test_off_by_a_person_stays_off(self):
        w = ok_world(); w[GRAPHQL] = {"out": history(ON_BY_US, OFF_BY_PERSON)}
        r = run_script(w)
        self.assertEqual(r.writes, [])
        self.assertIn("a person switched auto-merge off", r.summary)

    def test_three_github_switch_offs_and_no_fourth(self):
        w = ok_world(); w[GRAPHQL] = {"out": history(ON_BY_US, OFF_BY_GITHUB, ON_BY_US, OFF_BY_GITHUB, ON_BY_US, OFF_BY_GITHUB)}
        self.assertEqual(run_script(w).writes, [])

    def test_a_total_count_above_the_filtered_nodes_gets_past_the_history_check(self):
        for name, answer, how in HISTORY_ANSWERS:
            if how == PASSES:
                with self.subTest(name):
                    r = run_script(history_world(answer))
                    self.assertTrue(ended_as(r, how), r.out)
                    self.assertEqual(r.writes, ["app " + ENABLE])

    def test_a_history_longer_than_it_reads_fails_closed(self):
        for name, answer, how in HISTORY_ANSWERS:
            if how == TOO_LONG:
                with self.subTest(name):
                    r = run_script(history_world(answer))
                    self.failed_closed(r)
                    self.assertTrue(ended_as(r, how), r.out)

    def test_a_missing_or_non_boolean_flag_fails_closed_as_unreadable(self):
        for name, answer, how in HISTORY_ANSWERS:
            if how == UNREADABLE:
                with self.subTest(name):
                    r = run_script(history_world(answer))
                    self.failed_closed(r)
                    self.assertTrue(ended_as(r, how), r.out)

    def test_the_history_query_asks_whether_older_events_were_left_out_and_not_for_a_total(self):
        q = history_query(run_script(ok_world()))
        self.assertIn("timelineItems(last:100,itemTypes:[AUTO_MERGE_ENABLED_EVENT,AUTO_MERGE_DISABLED_EVENT])", q)
        self.assertIn("pageInfo{hasPreviousPage}", q)
        self.assertNotIn("totalCount", q)
        self.assertNotIn("totalCount", code(SCRIPT))

    def test_a_history_cut_short_stops_before_the_re_arm_rules_are_read(self):
        w = history_world(history(ON_BY_US, OFF_BY_PERSON, cut=True))
        self.failed_closed(run_script(w))

    def test_the_re_arm_rules_still_apply_when_the_total_count_is_above_the_nodes(self):
        person = run_script(history_world(history(ON_BY_US, OFF_BY_PERSON, totalCount=12)))
        self.assertEqual(person.writes, [])
        self.assertIn("a person switched auto-merge off", person.summary)
        capped = run_script(history_world(history(ON_BY_US, OFF_BY_GITHUB, ON_BY_US, OFF_BY_GITHUB, ON_BY_US, OFF_BY_GITHUB, totalCount=12)))
        self.assertEqual(capped.writes, [])
        self.assertIn("GitHub switched this pull request's auto-merge off 3 times", capped.summary)
        self.assertTrue(run_script(history_world(history(ON_BY_US, OFF_BY_GITHUB, totalCount=12))).enabled)

    def test_this_apps_auto_merge_on_a_pull_request_that_no_longer_qualifies_is_switched_off(self):
        w = with_pr(ok_world(), auto_merge=OUR_AUTO); w[TESTS_Q] = {"out": runs(run("all-tests", "completed", "failure", 40))}
        self.assertEqual(run_script(w).writes, ["app " + DISABLE])

    def test_a_persons_auto_merge_on_a_pull_request_that_does_not_qualify_is_left(self):
        w = with_pr(ok_world(), auto_merge=THEIR_AUTO); w[TESTS_Q] = {"out": runs(run("all-tests", "completed", "failure", 40))}
        self.assertEqual(run_script(w).writes, [])


class HistoryGuardMutants(unittest.TestCase):
    """Each mutant is the step's script with one change to the history guard; the tests above must tell it from the real script. A mutant that
    does not apply, or that no longer runs at all, would be caught by nothing, so those are checked first."""

    MUTANTS = [
        ("the guard is gone", "if cut is not False:", "if False:"),
        ("the guard is inverted", "if cut is not False:", "if cut is not True:"),
        ("the guard only looks when there are nodes", "if cut is not False:", "if cut is not False and nodes:"),
        ("the guard reads the total again", "if cut is not False:", 'if items.get("totalCount", 0) > len(nodes):'),
        ("the guard ends the job green", 'fail("the pull request\'s auto-merge history is longer', 'finish("the pull request\'s auto-merge history is longer'),
        ("the flag need not be a boolean", "isinstance(cut, bool) and ", ""),
        ("the nodes need not be a list", "isinstance(nodes, list) and ", ""),
        ("a node need not be an object", " and all(isinstance(n, dict) for n in nodes)", ""),
        ("a missing flag reads as not cut", 'items["pageInfo"]["hasPreviousPage"]', 'items.get("pageInfo", {}).get("hasPreviousPage", False)'),
        ("the query does not ask for the flag", "pageInfo{hasPreviousPage} ", ""),
        ("the query asks for the total as well", "pageInfo{hasPreviousPage} ", "totalCount pageInfo{hasPreviousPage} "),
    ]

    @staticmethod
    def caught(script):
        """The first thing the tests above check that this script does differently from the real one, or None."""
        r = run_script(ok_world(), script=script)
        if "Traceback" in r.out or "SyntaxError" in r.out:
            raise AssertionError("the mutant no longer runs: " + r.out)
        q = history_query(r)
        if q is None or "pageInfo{hasPreviousPage}" not in q or "totalCount" in q:
            return "the history query"
        for name, answer, how in HISTORY_ANSWERS:
            if not ended_as(run_script(history_world(answer), script=script), how):
                return name
        return None

    def test_every_mutant_is_caught(self):
        for name, old, new in self.MUTANTS:
            with self.subTest(name):
                self.assertEqual(SCRIPT.count(old), 1, "the mutant does not apply")
                self.assertIsNotNone(self.caught(SCRIPT.replace(old, new)), "no test tells this mutant from the real script")


class FailSafe(Base):
    def failsafe(self, p):
        return run_script({PR_Q: {"out": p}, DISABLE: {"out": ""}}, script=FAILSAFE)

    @unittest.skipUnless(shutil.which("jq"), "jq is not installed")
    def test_the_fail_closed_step(self):
        self.assertEqual(self.failsafe(pr(auto_merge=OUR_AUTO)).writes, ["app " + DISABLE])
        self.assertEqual(self.failsafe(pr(auto_merge=THEIR_AUTO, title="  Hold: x")).writes, ["app " + DISABLE])
        self.assertEqual(self.failsafe(pr(auto_merge=THEIR_AUTO, labels=[{"name": " HOLD "}])).writes, ["app " + DISABLE])
        self.assertEqual(self.failsafe(pr(auto_merge=THEIR_AUTO)).writes, [])
        self.assertEqual(self.failsafe(pr()).writes, [])


# A reader of GitHub's expression language, as far as the job's `if` uses it: && || ! == != ( ), 'strings', null, true, false, numbers,
# contains(), and context paths with .name and [n]. A missing property is null; == compares strings ignoring case and other kinds as numbers
# (null 0, false 0, true 1, '' 0, any other string its number or NaN); && and || give one of their sides, as GitHub's do.
def gh_expr(text, ctx):
    toks = re.findall(r"\s*(&&|\|\||==|!=|!|\(|\)|\[|\]|,|\.|'(?:[^']|'')*'|[0-9]+|[A-Za-z_][A-Za-z0-9_-]*)", text)
    if "".join(toks).replace(" ", "") != re.sub(r"\s+", "", text):
        raise ValueError("an expression this reader does not know: " + text)
    toks = [t.strip() for t in toks]
    pos = [0]

    def peek():
        return toks[pos[0]] if pos[0] < len(toks) else None

    def take(want=None):
        t = peek()
        if t is None or (want is not None and t != want):
            raise ValueError("expected %r at %r" % (want, t))
        pos[0] += 1
        return t

    def num(v):
        if v is None or v is False:
            return 0.0
        if v is True:
            return 1.0
        if isinstance(v, (int, float)):
            return float(v)
        if isinstance(v, str):
            try:
                return float(v) if v.strip() else 0.0
            except ValueError:
                return float("nan")
        return float("nan")

    def eq(a, b):
        if isinstance(a, str) and isinstance(b, str):
            return a.casefold() == b.casefold()
        if isinstance(a, (dict, list)) or isinstance(b, (dict, list)):
            return a is b
        return num(a) == num(b)

    def truthy(v):
        return not (v is None or v is False or v == "" or (isinstance(v, float) and (v == 0 or v != v)) or (type(v) is int and v == 0))

    def primary():
        t = take()
        if t == "(":
            v = orx()
            take(")")
            return v
        if t.startswith("'"):
            return t[1:-1].replace("''", "'")
        if t.isdigit():
            return int(t)
        if t in ("null", "true", "false"):
            return {"null": None, "true": True, "false": False}[t]
        if peek() == "(":
            take("(")
            args = [orx()]
            while peek() == ",":
                take(",")
                args.append(orx())
            take(")")
            if t != "contains" or len(args) != 2:
                raise ValueError("a function this reader does not know: " + t)
            hay, needle = args
            if isinstance(hay, list):
                return any(eq(x, needle) for x in hay)
            return ("" if hay is None else str(hay)).casefold().find(("" if needle is None else str(needle)).casefold()) >= 0
        v = ctx.get(t)
        while peek() in (".", "["):
            if take() == ".":
                k = take()
                v = v.get(k) if isinstance(v, dict) else None
            else:
                i = int(take())
                take("]")
                v = v[i] if isinstance(v, list) and i < len(v) else None
        return v

    def cmp():
        if peek() == "!":
            take("!")
            return not truthy(cmp())
        v = primary()
        while peek() in ("==", "!="):
            op = take()
            w = primary()
            v = eq(v, w) if op == "==" else not eq(v, w)
        return v

    def andx():
        v = cmp()
        while peek() == "&&":
            take()
            w = cmp()
            v = w if truthy(v) else v
        return v

    def orx():
        v = andx()
        while peek() == "||":
            take()
            w = andx()
            v = v if truthy(v) else w
        return v

    v = orx()
    if peek() is not None:
        raise ValueError("left over at %r" % peek())
    return truthy(v)


JOB_IF = RAW[RAW.index("    if: >-\n") + len("    if: >-\n"):RAW.index("    # One job per pull request at a time")]
REPO = "o/r"


def pr_event(action, draft=False, base="main", fork=False, **extra):
    e = {"action": action, "pull_request": {"number": 7, "draft": draft, "base": {"ref": base},
                                            "head": {"repo": {"full_name": "x/fork" if fork else REPO}}}}
    e.update(extra)
    return ("pull_request_target", e)


def dispatch(ref="refs/heads/main"):
    return ("workflow_dispatch", {"inputs": {"pr": "7", "head": HEAD}, "ref": ref})


def wr_event(path=".github/workflows/tests.yml", event="pull_request", conclusion="success", prs=True, fork=False):
    return ("workflow_run", {"action": "completed", "workflow_run": {
        "event": event, "path": path, "conclusion": conclusion, "head_repository": {"full_name": "x/fork" if fork else REPO},
        "pull_requests": [{"number": 7}] if prs else []}})


def on_types():
    on = RAW[RAW.index("\non:\n"):RAW.index("\npermissions: {}\n")]
    return re.search(r"pull_request_target:\n    types: \[([^\]]*)\]", on).group(1).split(", ")


def job_runs(ev, client_id="123"):
    # what GitHub does: the event must be one of `on:`'s types, then the job's `if` must hold
    name, payload = ev
    if name == "pull_request_target" and payload["action"] not in on_types():
        return False
    return gh_expr(JOB_IF, {"vars": {"MERGE_APP_CLIENT_ID": client_id}, "github": {"event_name": name, "repository": REPO, "ref": payload.get("ref"), "event": payload}})


class WhichEventsRunTheJob(unittest.TestCase):
    # Each run of the job is a billed minute; these are the events that run it, read from the job's own `if` and `on:` with the reader above.
    def test_the_reader_reads_github_expressions_as_github_does(self):
        c = {"a": {"b": "Main", "n": None, "l": [{"x": 1}]}}
        for text, want in (("a.b == 'main'", True), ("a.n == null", True), ("a.gone != null", False), ("a.l[0].x != null", True),
                           ("a.l[1].x != null", False), ("contains(a.b, 'AI')", True), ("contains(a.gone, 'hold')", False),
                           ("!(a.b == 'x') && (a.n || 'y') == 'Y'", True), ("a.n == ''", True), ("'' != ''", False)):
            with self.subTest(text):
                self.assertEqual(gh_expr(text, c), want)
        with self.assertRaises(ValueError):
            gh_expr("startsWith(a.b, 'M')", c)

    def test_the_pull_request_events_it_listens_for(self):
        self.assertEqual(on_types(), ["edited", "ready_for_review", "synchronize", "labeled", "unlabeled"])

    def test_events_that_run_it(self):
        for ev in (pr_event("synchronize"), pr_event("ready_for_review"), pr_event("unlabeled", label={"name": "docs"}),
                   pr_event("unlabeled", label={"name": "hold"}),
                   pr_event("edited", changes={"title": {"from": "HOLD: x"}}), pr_event("edited", changes={"title": {"from": "x"}, "body": {"from": ""}}),
                   pr_event("edited", changes={"base": {"ref": {"from": "dev"}}}),
                   # a retarget away from main still runs (and the environment's main-only rule refuses it), as before
                   pr_event("edited", base="dev", changes={"base": {"ref": {"from": "main"}}}),
                   pr_event("labeled", label={"name": "hold"}), pr_event("labeled", label={"name": " HOLD "}), pr_event("labeled", label={"name": "Hold"}),
                   wr_event(), wr_event(path=".github/workflows/merge-by-policy-wake.yml", event="pull_request_review"),
                   wr_event(path=".github/workflows/merge-by-policy-wake.yml", event="pull_request_review", conclusion="failure")):
            with self.subTest(ev):
                self.assertTrue(job_runs(ev))

    def test_events_that_do_not(self):
        for ev in (pr_event("opened"), pr_event("reopened"),
                   pr_event("edited", changes={"body": {"from": "old"}}), pr_event("edited", changes={}), pr_event("edited"),
                   pr_event("labeled", label={"name": "docs"}), pr_event("labeled", label={"name": "run-evals"}), pr_event("labeled"),
                   wr_event(conclusion="failure"), wr_event(conclusion="cancelled"), wr_event(conclusion="skipped"), wr_event(conclusion=None),
                   wr_event(conclusion="timed_out"), wr_event(conclusion="action_required"),
                   # unchanged from before: drafts, other bases, forks, other workflows and runs with no pull request
                   pr_event("synchronize", draft=True), pr_event("synchronize", base="dev"), pr_event("synchronize", fork=True),
                   pr_event("edited", fork=True, changes={"base": {"ref": {"from": "dev"}}}),
                   wr_event(path=".github/workflows/publish.yml"), wr_event(event="push"), wr_event(prs=False), wr_event(fork=True),
                   wr_event(path=".github/workflows/merge-by-policy-wake.yml", event="pull_request")):
            with self.subTest(ev):
                self.assertFalse(job_runs(ev))

    def test_an_edit_that_may_bring_a_line_to_wait_for_runs_it(self):
        def edited(body, **extra):
            name, e = pr_event("edited", changes={"body": {"from": "old"}}, **extra)
            e["pull_request"]["body"] = body
            return (name, e)
        for line in COUNTS + ["Merge after: " + PR50]:
            self.assertTrue(job_runs(edited("What changes.\n" + line)), line)
        for body in ("What changes.", "It is after the release.", "A merge.", "", None):
            self.assertFalse(job_runs(edited(body)), body)
        self.assertFalse(job_runs(edited("Merge after: " + PR50, draft=True)))
        self.assertFalse(job_runs(edited("Merge after: " + PR50, fork=True)))

    def test_a_dispatch_runs_it_on_main_alone(self):
        self.assertTrue(job_runs(dispatch()))
        for ref in ("refs/heads/feature", "refs/tags/main", "refs/heads/main/x", ""):
            self.assertFalse(job_runs(dispatch(ref)), ref)
        self.assertFalse(job_runs(dispatch(), client_id=""))

    def test_unset_client_id_runs_nothing(self):
        for ev in (pr_event("synchronize"), wr_event()):
            self.assertFalse(job_runs(ev, client_id=""))

    def test_every_event_that_can_lift_a_hold_runs_it(self):
        # a hold is lifted by a title edit or by taking the label off: both must reach the job, or a pull request that should merge stays held
        self.assertIn("unlabeled", on_types())
        self.assertTrue(job_runs(pr_event("edited", changes={"title": {"from": "HOLD: wait"}})))
        self.assertTrue(job_runs(pr_event("unlabeled", label={"name": "HOLD"})))

    def test_tests_runs_on_the_events_dropped_here(self):
        # opened, reopened and a description edit are left to the Tests run they start: tests.yml must keep them
        tests = read(os.path.join(WF, "tests.yml"))
        types = re.search(r"\n  pull_request:\n(?:    .*\n)*?    types: \[([^\]]*)\]", tests).group(1).split(", ")
        for t in ("opened", "reopened", "edited", "synchronize"):
            self.assertIn(t, types)

    def test_all_tests_needs_every_job_so_the_runs_conclusion_is_its_own(self):
        # the job waits for a Tests run that succeeded; that is all-tests' green only if no job of the run is outside all-tests' needs
        tests = read(os.path.join(WF, "tests.yml"))
        jobs = re.findall(r"(?m)^  ([a-z][a-z0-9-]*):\n", tests[tests.index("\njobs:\n"):])
        needs = re.search(r"(?m)^  all-tests:\n(?:    .*\n|\s*\n)*?    needs: \[([^\]]*)\]", tests).group(1).split(", ")
        self.assertEqual(sorted(needs), sorted(j for j in jobs if j != "all-tests"))
        self.assertRegex(tests, r"(?m)^  all-tests:\n(?:    .*\n)*?    if: \$\{\{ always\(\) \}\}\n")


class Shape(unittest.TestCase):
    def test_triggers_run_mains_copy_only(self):
        on = RAW[RAW.index("\non:\n"):RAW.index("\npermissions: {}\n")]
        self.assertIn("pull_request_target:", on)
        self.assertIn("workflow_run:", on)
        self.assertIn("workflows: [Tests, merge-by-policy-wake]", on)
        self.assertNotRegex(on, r"\n  pull_request:|\n  pull_request_review:|\n  check_run:|\n  push:|\n  schedule:")
        # a dispatch says which pull request, and the job's `if` takes it on main alone
        self.assertEqual(re.findall(r"(?m)^      ([a-z]+):$", on[on.index("\n  workflow_dispatch:"):]), ["pr", "head"])

    def test_the_on_switch_and_the_workflow_run_arm(self):
        cond = RAW[RAW.index("    if: >-"):RAW.index("    concurrency:")]
        self.assertIn("vars.MERGE_APP_CLIENT_ID != ''", cond)
        self.assertIn("github.event.workflow_run.path == '.github/workflows/tests.yml'", cond)
        self.assertIn("github.event.workflow_run.head_repository.full_name == github.repository", cond)
        self.assertIn("github.event.pull_request.head.repo.full_name == github.repository", cond)

    def test_permissions_none_at_the_top_reads_only_in_the_job_two_for_the_app(self):
        self.assertIn("\npermissions: {}\n", RAW)
        job = RAW[RAW.index("    permissions:\n"):RAW.index("    steps:")]
        self.assertNotIn("write", job)
        self.assertEqual(re.findall(r"permission-([a-z-]+): (\w+)", RAW), [("contents", "write"), ("pull-requests", "write")])

    def test_no_checkout_one_pinned_action_no_expression_in_run_one_secret_once(self):
        self.assertEqual(re.findall(r"(?m)^\s*(?:- )?uses: (\S+)", RAW), ["actions/create-github-app-token@64ab729a6294000f5aa4a4bc0b73d1f32bc45510"])
        self.assertEqual(re.findall(r"secrets\.[A-Z_]+", RAW), ["secrets.MERGE_APP_PRIVATE_KEY"])
        self.assertIn("environment: merge-by-policy", RAW)
        for text in (SCRIPT, FAILSAFE):
            self.assertNotIn("${{", text)
        self.assertNotIn("checkout", code(RAW))
        self.assertNotIn("--admin", code(RAW))

    def test_the_concurrency_group_is_the_jobs_and_never_cancels(self):
        self.assertNotIn("\nconcurrency:", RAW)
        self.assertIn("    concurrency:\n      group: merge-by-policy-", RAW)
        self.assertIn("cancel-in-progress: false", RAW)

    def test_the_fail_closed_step_runs_after_a_failure_or_a_cancel(self):
        self.assertIn("if: (failure() || cancelled()) && steps.token.outcome == 'success'", RAW)

    def test_the_wake_holds_nothing(self):
        self.assertIn("\npermissions: {}\n", WAKE)
        # its one expression is where it runs, read from three repository variables (as tests.yml's short jobs); nothing else is read or given
        self.assertEqual(code(WAKE).count("${{"), 1)
        self.assertIn("\n" + WAKE_RUNS_ON + "\n", code(WAKE))
        rest = code(WAKE).replace(WAKE_RUNS_ON, "")
        for word in ("secrets.", "environment:", "uses:", "${{", "checkout", "github."):
            self.assertNotIn(word, rest)
        self.assertIn("pull_request_review:", WAKE)

    def test_the_merge_job_runs_on_githubs_runner_only(self):
        # it holds the merge App's key: never on a runner that the variables of the tests name, only on one that GitHub hosts
        self.assertIn("\n" + HOSTED_RUNS_ON + "\n", code(RAW))
        self.assertNotIn("GP_CI_RUNS_ON", code(RAW))
        self.assertNotIn("GP_CI_FAST_RUNS_ON", code(RAW))

    def test_tests_is_the_name_the_workflow_run_trigger_waits_for(self):
        tests = read(os.path.join(WF, "tests.yml"))
        self.assertRegex(tests, r"(?m)^name: Tests$")
        self.assertRegex(tests, r"(?m)^  all-tests:$")
        self.assertRegex(WAKE, r"(?m)^name: merge-by-policy-wake$")


if __name__ == "__main__":
    unittest.main(verbosity=2)
