# gp-attach

On a machine with a [key service](../../README.md#key-service), Block's buzz-mcp reads a file to send only from the key service's `files/` folder, which the session cannot write. `gp-attach` puts one file there for the agent, through the key service's outbox, and prints the path to pass to the Buzz `send` tool:

```sh
gp-attach [--socket <folder>] <file>
```

It is the fallback for the [outbox attach](../../adapters/buzz/README.md#outbox-attach) hook, which does the same for every file a send names by its own path: the agent passes its path to `send`, and if that ever fails, it runs `gp-attach <file>` and sends the path it prints. It runs the hook's own code ([`adapters/buzz/hooks/outbox-attach.py`](../../adapters/buzz/hooks/outbox-attach.py)), so the checks, the copy, the wait and the refusals are the hook's:

- the file must be a regular file the agent can read, of at most 64 MiB, with a name of letters, digits, spaces and `. _ + = , @ ( ) -`;
- it is copied into `/srv/ghost-protocol/<name>/outbox/` under a dot name, made readable by the key's group (`0640`), and renamed to `<8 hex>-<name>`;
- it waits, for at most 20 seconds, until the key service's copy step has moved it into `/srv/ghost-protocol/<name>/files/` with the same bytes, then prints `/srv/ghost-protocol/<name>/files/<8 hex>-<name>`.

A path already in `files/` is printed as it is. With no key service, it prints the path as given: buzz-mcp reads it as it is.

- `--socket` names the key service's socket folder, `/run/ghost-protocol-key/<name>`. Without it, `GP_KEY_SOCKET` does, else the plugin's `buzz_key_socket` when it is in the environment, else the one key service on this machine whose outbox this user can write. With several and none named, it asks for `--socket` (exit 2).

Exit codes: 0 the path is on stdout; 1 refused (one line on stderr, starting `gp-attach:`, that names the file and what to do; what it put in the outbox is taken back out); 2 usage.

The plugin's [`bin/gp-attach`](../../bin/gp-attach) puts it on the PATH of the agent's Bash tool (Claude Code adds a plugin's `bin/` folder there). It needs bash and python3 3.9 or later. Its tests are the hook's: `adapters/buzz/test/outbox-attach.test.mjs`.
