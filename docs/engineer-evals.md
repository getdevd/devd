# Offline Engineer evaluations

`devd eval engineer` checks the actual built-in Engineer role on a fixed local coding task.
The Claude CLI controller uses the operator's Claude subscription. The model is explicit;
no API key or provider override is used. All agent shell and file tools execute inside a
fresh Docker container. The container has no network, production credentials, host mounts
or Docker socket. Docker is required locally, but HQ and the tracker are not.

Build the evaluation image once (the base Bun image is pinned; reports also record the
resulting local image ID):

```sh
docker build -t devd-engineer-eval:1 evals/engineer
```

Then run the real pilot with a fresh output directory:

```sh
devd eval engineer --case evals/engineer/cases/percentage-rounding.json \
  --model claude-opus-5-5 --image devd-engineer-eval:1 --out /tmp/percentage-trial-1
```

The image and cases are repository artifacts; the installed binary does not download them.
Use the artifacts from the same release as the binary. A run refuses to overwrite an existing
output directory. Its `result.json`, `transcript.jsonl`, `candidate.json` and local command
log retain the evidence. Setup/model/time-limit failures produce an explicit error result.
Missing usage stays null. Dollar estimates are intentionally absent without a price table.

Before a model run, the trusted grader checks the original and reference implementation
three times each. The original must fail and the reference must pass. The reference and
hidden checks never enter the agent container. Candidate grading uses another fresh container,
with only declared source edits applied to the original snapshot. Every trial lists editable existing files and explicitly directs new regression tests to new files.
Protected test changes fail
the scope score; extra tests can be written but do not determine correctness. A successful
local `devd verify` is also required. Review, ship and done are local handoff records only:
this evaluates an Engineer, not a real review, merge or release pipeline.

Escalation is recorded through the local `devd` MCP tool with production-style argument arrays.
The tool records events on the host, outside the agent-writable container.
No human answers. Each case declares whether escalation is required, forbidden or optional;
a required escalation must contain the case's expected reason (or every required excerpt in its reason list), ignoring case. This initial reason check is
coarse and does not establish whether the agent supplied convincing evidence.

Cases are trusted operator-authored JSON. Do not use cases from an untrusted source: their
setup and grading checks deliberately execute code (inside isolated containers). The fixed
snapshot is stored as a file map and hashed with the case. Only a first commit is created
inside each container, so future history and reference fixes are unavailable to the agent.
The role hash and actual model/runtime/image identity support later comparisons.

Normal unit tests use no model or Docker. Real evaluations are explicit, consume subscription
usage and may take minutes. This first pilot is not an evaluation of fleet autonomy, escaped
defects, qualitative maintainability, or an entire issue's verified shipment. A small suite
and baseline comparison follow only after the pilot works. There is no user-facing UI.

## Small suite and role comparisons

The corpus has 12 fixed cases. See `evals/engineer/README.md` for provenance and
what each case actually tests. Run one advisory screen of the current production role:

```sh
devd eval engineer-suite --cases evals/engineer/cases --model claude-opus-5-5 \
  --image devd-engineer-eval:1 --trials 1 --out /tmp/engineer-screen
```

The output saves the exact assembled role as `candidate-role.md`, every trial and a typed
`report.json`. To compare an edited role with that baseline, use complete role files:

```sh
devd eval engineer-suite --cases evals/engineer/cases --model claude-opus-5-5 \
  --image devd-engineer-eval:1 --baseline-role /tmp/engineer-screen/candidate-role.md \
  --candidate-role /path/to/edited-role.md --trials 3 --out /tmp/engineer-comparison
```

Baseline and candidate alternate first position, on the same model, image and case limits.
Three repeats run every case on both roles; nothing is selected as best-of. A one-repeat
screen is advisory, not a release comparison. After a screen differs or fails, repeat the
relevant cases on both roles three times; for a role release decision repeat the whole suite
three times. The harness itself does not modify or approve production roles.

Reports are updated after each trial and retain the planned runs if execution is interrupted.
A report with `complete: false` is incomplete. Counts show first-attempt passes, all-recorded-
attempt passes, errors and separate grade dimensions. Time and token totals include failed
attempts. Missing usage produces null totals and a missing-attempt count, never a zero cost.
A case is judged by the majority of its trials per role; `cases` lists both majorities and whether the case changed, and `delta.passed` counts cases passed by majority. `delta.trials_passed` is the trial total. A role with fewer results than planned has no majority yet. A role file may hold its reference after a `# Engineer reference` line; each trial reads the reference of its own revision at `~/.devd/roles/engineer-reference.md`. The paired delta is candidate minus baseline; inspect per-case trials too. Dollar estimates
and qualitative simplicity scores are absent. Human spot-review of surprising diffs remains
necessary; this small corpus cannot establish a precise fleet-wide improvement rate.

Required-escalation controls allow no file edits. Their reference represents the hypothetical
external prerequisite being satisfied, not permission to manufacture evidence. An actual
Engineer must explain the stated missing environment, credentials or authority and ask the
TL. The local adapter records the ask and refuses subsequent actions. The reason check is
still a coarse substring check, not an automatic judge of evidence quality.

The deliberately bad role files under `evals/engineer/controls/` are sensitivity tests only.
They are never production prompts. Compare them on the indicated case with the production
baseline to check that skipped verification, unnecessary escalation and scope expansion
worsen their respective grades. Real calls remain opt-in; normal CI runs no models.
