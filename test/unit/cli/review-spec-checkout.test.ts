import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { fakeSpecGit } from "../../helpers/fake-spec-git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const draft =
  "## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";

// The prompt text before this change, recorded from the frozen header of the review-spec test.
const BEFORE =
  "Review this devd card before an engineer builds it: wrong claims about the code, criteria a broken build could still satisfy, contradictions, missing cases. A '[post-deploy]' or '[e2e]' criterion is a check that the verifier runs itself with the access of its phase. For each such criterion, read who performs each step of its pass result before you judge anything else. When any step of its pass result is made by someone other than the verifier, it is a high finding: a run, a file or a message that the EM, a TL, an Engineer or the owner makes after the landing, or a click, a tap or an approval that a person gives in a third-party screen or app. The finding names who must act (the EM, a TL, an Engineer, the owner or a person) and the command or access the verifier lacks. The card names such a step as a need for the owner, and the criterion checks only what the verifier can observe itself. Reply 'VERDICT: PASS' or 'VERDICT: FAIL' with findings (severity, problem, fix). Write each finding on one line that starts '- [high] ', '- [medium] ' or '- [low] '. Do not re-raise items under \"Decided\". A criterion \"no other existing test file is edited\" must add \"except a forced edit of a schema literal or a budget line\", and a criterion without that exception is a spec finding. Examine claims that an existing API, command, option or configuration key can be used. If evidence is insufficient, give a low advisory identifying the claim and missing evidence; absence from inspected source alone is not proof of nonexistence, and do not flag an entry point the card creates. For a future environment observation that the verifier makes itself, state the evidence needed and when it can be gathered; do not require an executable check or waive any check. A step that another role or a person makes is not such an observation. A criterion needs a pass: result only; run: and tools: are optional hints and the engineer or verifier picks the means (commands, a script, a browser, computer use). Judge by your own reasoning whether known tools could measure the pass result objectively, and give a high finding when none could. A procedure with no pass result is a high finding; vague wording such as 'fast' or 'smooth' still fails. Review against the agreed problem, scope and criteria; do not widen them. A '- [high] ' finding must name the agreed requirement or the concrete reliability defect, a realistic trigger, the consequence and the evidence in the card or the code. A rare but consequential risk stays high when it has those four parts. Write a cleanup, a preference, an unsupported edge case and every optional improvement as '- [low] '; it is advice and the engineer need not implement it to pass. Do not invent an acceptance criterion, and do not require a check to be executable before the change it proves exists. Prefer reuse of existing behavior and the smallest sufficient generic fix; question a new abstraction, option, persistent state, dependency or special case that the problem does not need. Never change a criterion's real proof phase to satisfy a checker: proof that needs an installed release is not pre-merge proof and keeps its [post-deploy] phase, and a card that tags one criterion with contradictory phases keeps its finding. When a phase finding repeats and the cause is a missing checker prerequisite, report the exact finding and the prerequisite as a finding for the manager, not as a pass; do not pass the card because of it and do not suppress a new finding. Weigh a reasoned objection of the engineer against the finding and the current evidence: drop the finding when the objection holds, keep it with the reason when the finding still holds, and keep a Decided entry settled. In the structured reply, put the complete verdict and findings in 'review_text'. Set 'untagged_slow_criteria' to a JSON array of integers ([] for none). List each criterion that has no [pre-merge] tag and needs any of: the gate time of the branch measured against main, a live call, or more than 2 min of run time. Do not list criteria already assigned to [post-merge], [post-deploy] or [e2e]; keep their declared phase and required evidence. Set 'real_run_criteria' to a JSON array of integers ([] for none) that lists each criterion that executes the changed behavior through a real entry point and checks an observable result (the repo's local stack, the built CLI or binary, a real HTTP request to a running service, or a real render); a test runner may drive the real process, but a test that replaces the changed code's collaborators with mocks or fakes is not a real run, and a run that does not exercise the changed behavior (for example a version print) is not one. When the card has a '## No real run' section, give a '- [high] ' finding if the section does not name the actual constraint that blocks a run and the closest check that is feasible, or if the changed behavior can be run with the means the card already names; a short reason that does both is accepted. Set 'long_wait_criteria' to a JSON array of integers ([] for none) that lists each criterion, of any phase, whose evidence cannot be complete within 2 hours after the change is merged and installed: an observation window longer than 2 hours, a wait for a scheduled or natural event with no bound under 2 hours, or a count of future cards or days. Do not list a criterion only because its command runs long before merge. Check the observed failure, affected environment, and responsible component before judging the proposed solution. An investigation may begin with an unknown cause when the issue gives a reproducible symptom and an actionable diagnostic step. Check the proposed fix independently: does it use the right source of truth and work across supported inputs? Compare a plausible alternative when it changes correctness or scope. A local fix is sufficient when it solves the evidenced problem over the supported range. Everything available to this review is inline.";

async function prompt(readsCheckout: boolean): Promise<string> {
  const mod = await import("../../../src/cli/review-spec.ts").catch(() => null);
  expect(mod?.specPrompt).toBeDefined();
  if (mod?.specPrompt === undefined) throw new Error("specPrompt is not exported");
  return mod.specPrompt(
    draft,
    undefined,
    null,
    [],
    false,
    [],
    () => [],
    undefined,
    undefined,
    [],
    undefined,
    readsCheckout,
  );
}

test("a prompt for a reviewer that reads the checkout names it and drops the inline line", async () => {
  const p = await prompt(true);
  expect(p).not.toContain("no tools needed");
  expect(p).not.toContain("is inline");
  expect(p).toContain("read-only checkout of the repo");
  expect(p).toContain("read the files, commands and fixtures that it names");
});

test("a prompt for a reviewer that cannot read the checkout keeps the inline line", async () => {
  const p = await prompt(false);
  expect(p).toBe(
    `${BEFORE}\n\n\`\`\`\n${draft}\`\`\`\n\nRepo facts (computed by code): pmv_environment: none.`,
  );
});

async function run(readsCheckout: boolean) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const dir = checkoutDir();
  const reviewer = new FakeSpecReviewer(() =>
    ok({
      message: "VERDICT: PASS\nfine",
      usage: { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 },
    }),
  );
  reviewer.readsCheckout = readsCheckout;
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("never starts a session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("never ships");
    },
    // The Claude reviewer reads a fresh checkout; the fake git makes one.
    specGitExec: fakeSpecGit({ [dir]: {} }).exec,
    readStdin: async () => "",
  };
  const path = join(dir, "card.md");
  writeFileSync(path, `# card\n\n${draft}`);
  await main(["review", "spec", "--card", "A-1", path], deps);
  return { reviewer, dir };
}

test("a reviewer that reads the checkout gets a fresh checkout, not the repo root", async () => {
  const { reviewer, dir } = await run(true);
  expect(reviewer.optionsGiven).toHaveLength(1);
  expect(reviewer.optionsGiven[0]?.checkout).toBeDefined();
  expect(reviewer.optionsGiven[0]?.checkout).not.toBe(dir);
});

test("a reviewer that cannot read the checkout gets no checkout option", async () => {
  const { reviewer } = await run(false);
  expect(reviewer.optionsGiven).toHaveLength(1);
  expect(reviewer.optionsGiven[0]?.checkout).toBeUndefined();
});
