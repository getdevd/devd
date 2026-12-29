# Contracts of the automated model calls

Every place where devd calls a model by itself, with what it asks, which response schema
applies, whether the provider gets the schema, and where the answer is checked. Interactive
manager, lead and engineer conversation is not listed.

`test/unit/docs/model-contracts.test.ts` keeps this file true. It scans the non-test
`src/**/*.ts` files for `.once(` calls, the literal `--output-schema` and the literal
`--json-schema`. Each match has the id `<file>:<enclosing function>#<n>`. The enclosing
function is the innermost function with a name (its own, or the variable, property or method
it is bound to). `<n>` counts the matches in that function from 1, in source order. Each id
needs exactly one entry below, and each entry needs a match. An entry starts with a
`### <id>` heading.

Evidence lines are `file:line` on `main` when the entry was written.

The scan matches every textual `.once(`, with no check of the receiver. A match that is not
a model call gets an entry marked "Not a model call".

## Entries

### src/sessions/codex/once.ts:codexArgs#1

- Request type: the existing one-shot verifier request: prompt, working directory,
  deadline, optional model and command restriction.
- Response schema: the caller's Zod schema, converted to JSON Schema in a temporary file.
  Every object property is required in the provider schema; value constraints and
  validation against the original caller schema remain unchanged.
- Provider gets the schema: yes, through `--output-schema`; the configured model is
  passed through `-m`, except when the existing `latest` selection uses the CLI default.
  Command-enabled checks retain the existing unrestricted Bash authority; `noBash`
  disables the shell tool and uses the read-only sandbox.
- Runtime validation: `parsed` checks process success, the structured answer against
  the caller's schema, and token usage against `SessionUsage`. Errors return
  `once-failed` without another provider call.
- Evidence: `src/sessions/codex/once.ts`, `test/unit/sessions/codex-once.test.ts`.

### src/cli/release.ts:callModel#1

- Request type: the release recipe `.devd/release.md` of the commit, read from a clone at
  that commit, as the prompt of one call in the clone (`callModel`, `src/cli/release.ts:233`).
  The call has a 2 hour limit, no added credential and `DEVD_ROLE=release` in its env. It is
  made once and never retried.
- Response schema: `Report` (`src/cli/release.ts:206`), an object with one string `report`.
- Provider gets the schema: yes, through `runner.once` (see
  `src/sessions/claude/runner.ts:once#1`).
- Runtime validation: `parseOnceOutput` checks the `Report` shape. A failed call ends the run
  with `release.stopped`: reason `cap` for a timeout, `failed` for any other failure.
- Evidence: `src/cli/release.ts:231-246`.

### src/gates/review/held.ts:once#1

- Not a model call: it only forwards to the wrapped runner after it has read the hold of the
  tool, and its call is listed under `src/sessions/claude/runner.ts:once#1` and
  `src/sessions/codex/once.ts:codexArgs#1`. It has an entry because the scan matches every
  textual `.once(` in non-test `src`, with no analysis of the receiver.
- Request type: none of its own. It forwards the request of its caller.
- Response schema: the schema in the forwarded request.
- Provider gets the schema: as the wrapped runner decides.
- Runtime validation: none here; the wrapped runner validates.
- Evidence: `src/gates/review/held.ts`, `test/unit/gates/held-reviewer.test.ts`.

### src/cli/worker.ts:once#1

- Not a model call: it only forwards to the wrapped runner, whose call is listed under
  `src/sessions/claude/runner.ts:once#1`. It has an entry because the scan matches every
  textual `.once(` in non-test `src`, with no analysis of the receiver.
- Request type: none of its own. It forwards the request of its caller to the wrapped runner
  (`src/cli/worker.ts:125`).
- Response schema: the schema in the forwarded request.
- Provider gets the schema: as the wrapped runner decides (see
  `src/sessions/claude/runner.ts:once#1`).
- Runtime validation: none here; the wrapped runner validates.
- Evidence: `src/cli/worker.ts:125`.

### src/gates/review/codex.ts:codexArgs#1

- Request type: a review prompt on stdin to `codex exec`. Today only the spec review passes
  a schema (`src/cli/review-spec.ts:1002`).
- Response schema: the `--output-schema` file is the JSON of the schema the caller gives.
  For the spec review it is `SPEC_REPLY_SCHEMA` (`src/cli/review-spec-slow.ts:8`). A call
  with no schema gets no flag.
- Provider gets the schema: yes, when the caller gives one, as the file `schema.json`
  (`src/gates/review/codex.ts:46`, `:187-188`).
- Runtime validation: the transport only runs `JSON.parse` on the final message
  (`src/gates/review/codex.ts:79-92`). The caller checks the shape with the Zod `SpecReply`
  (`src/cli/review-spec-slow.ts:26`, `:29`, `:45`).
- Evidence: `src/gates/review/codex.ts:46`, `:187-207`.

### src/poll/answerer.ts:answer#1

- Request type: a batch of up to 10 ask messages and the text of `decisions.md`
  (`src/poll/answerer.ts:118`).
- Response schema: `AnswerItems` (`src/poll/answerer.ts:12`), a strict Zod object.
- Provider gets the schema: yes, through `runner.once`.
- Runtime validation: `parseOnceOutput` parses the result with `AnswerItems`. `valid` and
  `storeReplies` then keep only an answer for a claimed id, once, with a quote that is a
  verbatim part of the decisions (`src/poll/answerer.ts:130`, `:137`).
- Evidence: `src/poll/answerer.ts:118-124`, `:130-135`.

### src/poll/answerer.ts:decide#1

- Request type: the decisions, the card text, named facts of the asker, optional options and
  one ask, with no tool at all (`noTools`), for the shadow pass of `devd poll`.
- Response schema: `Decision` (`src/poll/answerer.ts`), a strict Zod object.
- Provider gets the schema: yes, through `runner.once`.
- Runtime validation: `valid` keeps an answer only with a quote that is a verbatim part of the
  decisions, and an option that is a given key; any other answer counts as an escalation. The
  shadow stores the result as an event and acts on nothing.
- Evidence: `src/poll/answerer.ts` (`decide`), `test/unit/poll/answerer-shadow.test.ts`.

### src/sessions/claude/reviewer.ts:schemaArgs#1

- Request type: a prompt on stdin to `claude --print`. Both argument lists add the schema
  through `schemaArgs` (`src/sessions/claude/reviewer.ts:25`).
  - Without a checkout (`claudeArgs`, `:29`): no tools (`--tools ""`), `json` output, in a new
    empty temporary directory with the inherited environment. The spec review
    (`src/cli/review-spec.ts:1147`) and the quality judge (`src/ship/quality-judge.ts:90`) call it
    this way.
  - With a checkout (`checkoutArgs`, `:50`; only `devd review` passes one,
    `src/gates/review/gate.ts:697`): `stream-json` output, `--restricted`,
    `--setting-sources ""`, `--strict-mcp-config`, `--tools Read Grep Glob`,
    `--permission-mode dontAsk`, `--permission-prompts none`, the allow rules `Read(./**)`,
    `Grep(./**)` and `Glob(./**)`, and `--max-turns 30` (`:20`). The working directory is the
    temporary checkout of the reviewed commit and the environment is `sessionBaseEnv`
    (`:212`, `:213`).
- Response schema: the caller's schema as JSON: `VERDICT_SCHEMA` for `devd review`,
  `SPEC_REPLY_SCHEMA` for the spec review, `JUDGE_SCHEMA` for the quality judge. A call with no
  schema gets no flag.
- Provider gets the schema: yes, when the caller gives one (`--json-schema`,
  `src/sessions/claude/reviewer.ts:25`).
- Runtime validation: none at the transport; it passes `structured_output` of the `json` output,
  or of the stream's final `result` event, on as it is (`src/sessions/claude/reviewer.ts:138`). A
  final `result` with the subtype `error_max_turns` is a `process-failed` error (`:183`). The
  callers check the shape: `verdictOfStructured` for `devd review`, the Zod `SpecReply`
  (`src/cli/review-spec-slow.ts:29`, `:45`) for the spec review.
- Evidence: `src/sessions/claude/reviewer.ts:25`, `:29`, `:50`, `:138`, `:183`, `:212`;
  `test/unit/sessions/claude-reviewer-checkout.test.ts`.

### src/eval/replay-judge.ts:codexJudge#1

- Request type: the fixed replay judge prompt (`JUDGE_PROMPT`) filled with a TL question, the
  EM's reference answer and the answer to judge; run with no shell in a new temporary
  directory, with a 5 minute deadline and the judge model (`JUDGE_MODEL`).
- Response schema: `Verdict` (`src/eval/replay-judge.ts`), a strict Zod object
  `{ same: boolean, reason: string }`.
- Provider gets the schema: yes, through `codexOnce` (see
  `src/sessions/codex/once.ts:codexArgs#1`), with `noBash`.
- Runtime validation: `codexOnce` checks the answer against `Verdict`; a failure becomes the
  judge error, and `devd eval role` records the trial as an error.
- Evidence: `src/eval/replay-judge.ts`, `test/unit/eval/replay-judge.test.ts`.

### src/sessions/claude/runner.ts:once#1

- Request type: the one-shot structured call. A prompt on stdin, a working directory, a
  timeout and a Zod schema (`src/sessions/claude/runner.ts:499`).
- Response schema: the Zod schema of the request, turned into JSON schema with
  `z.toJSONSchema` (`$schema` removed).
- Provider gets the schema: yes, as `--json-schema` (`src/sessions/claude/runner.ts:512`).
- Runtime validation: `parseOnceOutput` parses the JSON document, rejects an error or a
  missing `structured_output`, and runs `schema.safeParse` on it
  (`src/sessions/claude/runner.ts:247-266`).
- Evidence: `src/sessions/claude/runner.ts:499-534`.

### src/tick/triage-providers/claude.ts:claude#1

- Request type: one triage prompt about up to 8 idle sessions' panes, run in a temporary
  directory (`src/tick/triage-providers/claude.ts:31`).
- Response schema: `Answer` (`src/tick/triage-providers/claude.ts:14`), a strict Zod object
  whose `verdicts` items are left unchecked, so one bad item cannot reject the whole answer.
- Provider gets the schema: yes, through `runner.once`.
- Runtime validation: `parseOnceOutput` runs `Answer` on the result. The triage code checks
  each pane's single item against `Verdict` with its id (`src/tick/triage.ts:132`).
- Evidence: `src/tick/triage-providers/claude.ts:28-35`, `src/tick/triage.ts:132`.

## Model calls outside the scan

These calls reach a model through `Reviewer.review` with no schema, so no pattern above
matches them. They are listed so the gap is visible. They are not entries: the test does not
check them. Each has a follow-up.

- Code review gate (`src/gates/review/gate.ts:499`).
  - Request type: the review prompt of the card text, the diff and the earlier findings,
    sent through `Reviewer.review` (`src/gates/review/gate.ts:499`).
  - Response schema: the Zod `Verdict` (`src/gates/review/verdict.ts:42`).
  - Provider gets the schema: no.
  - Runtime validation: `parseVerdict` parses the final message as JSON and runs
    `Verdict.safeParse` (`src/gates/review/verdict.ts:52-62`).
  - Gap: no provider schema.
- Quality judge (`src/ship/quality-judge.ts:75`).
  - Request type: the judge prompt of the card text and the landed diff, sent through
    `Reviewer.review` (`src/ship/quality-judge.ts:75`).
  - Response schema: the strict Zod `Reply` (`src/ship/quality-judge.ts:11`).
  - Provider gets the schema: no.
  - Runtime validation: `parseJudgeReply` cuts the text from the first `{` to the last `}`,
    parses it and runs `Reply.safeParse` (`src/ship/quality-judge.ts:41-53`).
  - Gap: no provider schema.
