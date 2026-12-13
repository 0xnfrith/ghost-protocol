# v0.23.13

- hosted: the agent's notes come as a prompt's additional context, not as keys typed into its terminal
- evals: every agent signs in by workload identity federation, never a plan token
- docker: the entrypoint's plugin commands run with the federation sign-in hidden
