# Security

## Report a vulnerability

Do not open a public issue. Use the "Report a vulnerability" button on the
repository's Security tab (GitHub private vulnerability reporting). Say which
version you ran, what you did and what happened. We aim to answer within
seven days.

## Permissions

devd runs every session as your own OS user. Each Claude session starts in
`bypassPermissions` mode (`src/sessions/claude/launch.ts`, `PERMISSION_MODE`).
No session stops for a permission prompt, because the sessions run with nobody
watching. A deny list (for example `git push` and `gh pr create`) and the guard
hooks are the other limits.

- On a one-machine macOS install, an ordinary Claude Engineer runs in a Bash
  sandbox. From Bash it can write only in its worktree, the `engineer_writable`
  paths of its project, a private git folder, the sandbox temp folder and the
  package caches. It reaches only these hosts: `github.com`, `api.github.com`,
  `codeload.github.com`, `objects.githubusercontent.com`, `registry.npmjs.org`,
  `registry.yarnpkg.com`, `pypi.org` and `files.pythonhosted.org`, plus the
  hosts in `sessions.engineer.allowed_hosts`.
- On Linux there is no Bash sandbox. Only a path deny on Edit and Write limits
  the Engineer, so a command can write what your user can.
- Other roles get no sandbox on any system.
- A session can read the files of your user. Use devd on issues you trust.

`devd doctor` prints a line `write boundary:` that says which limit your machine
has. On a one-machine macOS install it reads:

```text
write boundary: Bash sandbox set at each Engineer start (writes: worktree, private git folder, caches), and the Edit and Write path deny
```

On Linux it reads:

```text
write boundary: Edit and Write path deny only (the Bash sandbox check did not pass)
```

## Network use

devd sends no usage data to anyone. `docs/network.md` lists every host that
devd itself contacts.
