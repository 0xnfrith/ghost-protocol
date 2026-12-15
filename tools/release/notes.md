# v0.23.15

- tests.yml: an edit of a title or description copies the head's earlier all-tests verdict, and the evals are not run again
- tests.yml: a push to main whose tree the evals of its pull request's last run already passed on does not call them again
- evals: a daily cap of the CI evals' spend, off until a repository variable sets it
- eval-burn-day: take out the schedule, a clock outside the repository dispatches it
- hosted: a box given a persona may also be given its own layout and core memory (GP_PERSONA_PARTS)
