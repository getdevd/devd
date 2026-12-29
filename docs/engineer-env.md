# Variables for Engineer sessions

A session runs in a unit that gets only a fixed list of variables, because `systemctl show`
prints a unit's variables. So a variable that the shell profile exports does not reach the
commands an Engineer runs.

To give Engineer sessions on a machine a variable, write it to `~/.devd/engineer.env` on that
machine. devd reads the file at each start and each resume of an Engineer session there. No
other role and no detached devd command reads it. No value goes into a command line, the
unit or an event.

Format: one `NAME=value` or `export NAME=value` per line. The value is all text after the
first `=`, used as it is: no quote removal and no expansion. An empty line and a line that
starts with `#` are skipped.

The file is used only when it is a regular file, owned by the user that runs the session,
and not writable by group or others (`chmod 600`). Otherwise the session starts without it.

A line is skipped when its name is not a valid variable name, starts with `DEVD_`, is a
Claude credential, is a variable devd passes itself (for example `PATH` or `HOME`), or is
already set. A line is also skipped when the machine's `sh` cannot hold the name with the
value unchanged, for example a read-only name such as `UID` in bash. Such a line does not
stop the session.

Trust: the file is next to `config.json`, which already names commands devd runs, and the
machine's own user writes it. It gives its writer nothing that user does not have. devd does
not judge the purpose of a name. It protects only its own variables and the Claude login.

## Interactive Codex verifiers

devd starts and resumes Codex verifiers in its shared Linux worker supervisor. The
coordinator chooses the runner from the configured verifier model and dispatches it
to an eligible worker. Existing Claude Engineer configuration can be used as it is.

### Coordinator configuration

In the coordinator's `~/.devd/config.json`, add a model registry entry for the model
available to the trial account, and add `codex` to the designated worker's
`engineer_runners` list. Merge these example entries with the machine's connection
and repository settings. Replace the model ID with one available to the account.

```json
{
  "model_registry": [
    {"alias": "trial-codex", "provider": "openai", "model": "gpt-6.1-sol", "runner": "codex"}
  ],
  "verifier_model": "trial-codex",
  "machines": {
    "trial-worker": {
      "slots": 1,
      "engineer_runners": ["claude", "codex"],
      "ssh": {"host": "trial-worker.example", "user": "devd", "key": "/home/devd/.ssh/trial"}
    }
  }
}
```

Use this configuration on the isolated coordinator. Keep any other registry entries the installation already uses.

### Worker configuration

In the Linux worker's own `~/.devd/config.json`, configure a dedicated, absolute
Codex home. The worker account must own that directory, and group and other users
must lack write access.

```json
{
  "engineer_runners": {
    "codex": {
      "home": "/home/devd/.devd/codex-engineer",
      "network_access": false
    }
  }
}
```

For Codex engineers, optionally set `sessions.engineer.codex.context_tokens`
and `sessions.engineer.codex.autocompact_tokens` in the worker's configuration.
These map to Codex's context window and automatic compaction threshold on start
and resume. If both are set, the compaction threshold must be below the window.
Leave either setting unset to use the Codex client's default for it. The existing
`sessions.engineer.context_tokens` and `sessions.engineer.autocompact_percent`
settings apply to Claude.

Install Codex on the worker account's executable search path. Authenticate inside
the configured Codex home using the isolated trial account, and check the same home
before dispatching work.

```sh
CODEX_HOME=/home/devd/.devd/codex-engineer codex login status
```

Confirm that a workspace-write sandbox can start under the worker's Linux security
policy. On Ubuntu this may require an executable-specific AppArmor policy for
Codex. Validate the sandbox in the isolated worker before bootstrapping production.
devd provisions its hook manifest in the dedicated Codex home and checks any
existing copy. Review the four devd hooks in the dedicated Codex terminal. Start and resume check their effective trust for the worktree. The tool hook checks shell commands against devd’s existing guards, and refuses other tool calls. Session start binds the Codex conversation ID that later resumes use.

Shell networking defaults to off. A worker that reaches its coordinator through
Secure Shell (SSH) from inside the session needs explicit `network_access: true`
and host network rules appropriate for that worker. The flag permits connections
according to the host's network policy. Verify a real inbox read and acknowledgement
with the intended worker-to-coordinator route.

Start with a single worktree. The launch check refuses configured tool allowlists
or denylists, extra tools, configured tool servers, multiple worktree roots, and
custom Engineer effort settings for Codex. The initial
release covers sessions launched by devd. Keep any existing external Codex
sessions outside the trial.

## Provider and model per tech lead

An authenticated tech lead can configure how DevD launches its engineers,
reviewers and verifiers. Use model registry aliases already defined on the
coordinator. For example, from the `tl:devd` session:

```sh
devd config set lead_policy '{"engineer":"trial-codex","reviewers":{"default":["sonnet"],"code":["trial-codex"]},"verifier":"trial-codex"}'
```

The engineering manager can use `--project devd` to manage the same lead.
Reviewer lists preserve their order. A `spec`, `code` or `pmv` list takes
precedence over `default` for that review. Spec reviews with privileged
evidence need an explicit Claude reviewer in their effective list.

DevD saves the resolved provider and model when the first governed role starts.
Retries and later roles use that saved choice. To disable the policy for new
issues, run `devd config set lead_policy null` from the lead session.
Each worker still needs the selected runner, an eligible slot and a saved sign-in.
