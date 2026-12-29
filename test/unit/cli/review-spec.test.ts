import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

/** Spec review refuses a draft with no numbered criteria, as spawn does. */
const CRITERIA =
  "\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";

const USAGE = {
  input_tokens: 10,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 5,
};

const HEADER =
  "Review this devd card before an engineer builds it: wrong claims about the code, criteria a broken build could still satisfy, contradictions, missing cases. A '[post-deploy]' or '[e2e]' criterion is a check that the verifier runs itself with the access of its phase. For each such criterion, read who performs each step of its pass result before you judge anything else. When any step of its pass result is made by someone other than the verifier, it is a high finding: a run, a file or a message that the EM, a TL, an Engineer or the owner makes after the landing, or a click, a tap or an approval that a person gives in a third-party screen or app. The finding names who must act (the EM, a TL, an Engineer, the owner or a person) and the command or access the verifier lacks. The card names such a step as a need for the owner, and the criterion checks only what the verifier can observe itself. Reply 'VERDICT: PASS' or 'VERDICT: FAIL' with findings (severity, problem, fix). Write each finding on one line that starts '- [high] ', '- [medium] ' or '- [low] '. Do not re-raise items under \"Decided\". A criterion \"no other existing test file is edited\" must add \"except a forced edit of a schema literal or a budget line\", and a criterion without that exception is a spec finding. Examine claims that an existing API, command, option or configuration key can be used. If evidence is insufficient, give a low advisory identifying the claim and missing evidence; absence from inspected source alone is not proof of nonexistence, and do not flag an entry point the card creates. For a future environment observation that the verifier makes itself, state the evidence needed and when it can be gathered; do not require an executable check or waive any check. A step that another role or a person makes is not such an observation. A criterion needs a pass: result only; run: and tools: are optional hints and the engineer or verifier picks the means (commands, a script, a browser, computer use). Judge by your own reasoning whether known tools could measure the pass result objectively, and give a high finding when none could. A procedure with no pass result is a high finding; vague wording such as 'fast' or 'smooth' still fails. Review against the agreed problem, scope and criteria; do not widen them. A '- [high] ' finding must name the agreed requirement or the concrete reliability defect, a realistic trigger, the consequence and the evidence in the card or the code. A rare but consequential risk stays high when it has those four parts. Write a cleanup, a preference, an unsupported edge case and every optional improvement as '- [low] '; it is advice and the engineer need not implement it to pass. Do not invent an acceptance criterion, and do not require a check to be executable before the change it proves exists. Prefer reuse of existing behavior and the smallest sufficient generic fix; question a new abstraction, option, persistent state, dependency or special case that the problem does not need. Never change a criterion's real proof phase to satisfy a checker: proof that needs an installed release is not pre-merge proof and keeps its [post-deploy] phase, and a card that tags one criterion with contradictory phases keeps its finding. When a phase finding repeats and the cause is a missing checker prerequisite, report the exact finding and the prerequisite as a finding for the manager, not as a pass; do not pass the card because of it and do not suppress a new finding. Weigh a reasoned objection of the engineer against the finding and the current evidence: drop the finding when the objection holds, keep it with the reason when the finding still holds, and keep a Decided entry settled. In the structured reply, put the complete verdict and findings in 'review_text'. Set 'untagged_slow_criteria' to a JSON array of integers ([] for none). List each criterion that has no [pre-merge] tag and needs any of: the gate time of the branch measured against main, a live call, or more than 2 min of run time. Do not list criteria already assigned to [post-merge], [post-deploy] or [e2e]; keep their declared phase and required evidence. Set 'real_run_criteria' to a JSON array of integers ([] for none) that lists each criterion that executes the changed behavior through a real entry point and checks an observable result (the repo's local stack, the built CLI or binary, a real HTTP request to a running service, or a real render); a test runner may drive the real process, but a test that replaces the changed code's collaborators with mocks or fakes is not a real run, and a run that does not exercise the changed behavior (for example a version print) is not one. When the card has a '## No real run' section, give a '- [high] ' finding if the section does not name the actual constraint that blocks a run and the closest check that is feasible, or if the changed behavior can be run with the means the card already names; a short reason that does both is accepted. Set 'long_wait_criteria' to a JSON array of integers ([] for none) that lists each criterion, of any phase, whose evidence cannot be complete within 2 hours after the change is merged and installed: an observation window longer than 2 hours, a wait for a scheduled or natural event with no bound under 2 hours, or a count of future cards or days. Do not list a criterion only because its command runs long before merge. Check the observed failure, affected environment, and responsible component before judging the proposed solution. An investigation may begin with an unknown cause when the issue gives a reproducible symptom and an actionable diagnostic step. Check the proposed fix independently: does it use the right source of truth and work across supported inputs? Compare a plausible alternative when it changes correctness or scope. A local fix is sufficient when it solves the evidenced problem over the supported range. Everything available to this review is inline.";

function setup(message = "VERDICT: PASS\nfine") {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const dir = checkoutDir();
  const events: string[] = [];
  const reviewer = new FakeSpecReviewer(() => {
    events.push("reviewer");
    return ok({ message, usage: USAGE });
  });
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  async function cli(argv: readonly string[]) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home },
      cwd: dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        events.push(`err:${t}`);
        errText += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("these tests never ship");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err: errText };
  }
  const raw = (name: string, text: string | Uint8Array) => {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  };
  const file = (name: string, text: string | Uint8Array) => {
    const path = join(dir, name);
    writeFileSync(path, text + CRITERIA);
    return path;
  };
  return { reviewer, cli, file, raw, dir, events, home };
}

describe("devd review spec: the review tool", () => {
  test("the factory gets tool claude without review_tool, and the configured tool with it", async () => {
    const t = setup();
    const path = join(t.home, ".devd", "config.json");
    const base = { connections: {}, projects: {}, review_model: "some-model" };
    writeFileSync(path, JSON.stringify(base));
    await t.cli(["review", "spec", "--card", "A-1", t.file("a.md", "# card a\n")]);
    writeFileSync(path, JSON.stringify({ ...base, review_tool: "codex" }));
    await t.cli(["review", "spec", "--card", "A-1", t.file("b.md", "# card b\n")]);
    expect(t.reviewer.toolsGiven).toEqual(["claude", "codex", "codex", "claude"]);
    expect(t.reviewer.modelsGiven).toEqual(["some-model", "latest", "some-model", "latest"]);
  });
});

describe("devd review spec: verdict and exit code", () => {
  test("a PASS reply exits 0 and is printed unchanged", async () => {
    const t = setup("VERDICT: PASS\nfine");
    const spec = t.file("spec.md", "# card\n");
    const r = await t.cli(["review", "spec", "--card", "A-1", spec]);
    expect(r).toEqual({ code: 0, out: "VERDICT: PASS\nfine", err: "" });
  });

  test("a FAIL reply exits 1 and is printed unchanged", async () => {
    const t = setup("VERDICT: FAIL\n- major: x");
    const r = await t.cli(["review", "spec", "--card", "A-1", t.file("spec.md", "# card\n")]);
    expect(r).toEqual({ code: 1, out: "VERDICT: FAIL\n- major: x", err: "" });
  });

  test("a reply with no verdict line exits 1, is printed, and stderr names the missing line", async () => {
    const t = setup("no verdict here");
    const r = await t.cli(["review", "spec", "--card", "A-1", t.file("spec.md", "# card\n")]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("Invalid structured spec review: verdict");
    expect(r.err).toContain("no VERDICT: PASS or VERDICT: FAIL line");
  });

  test("a blank first line before VERDICT: PASS still passes", async () => {
    const t = setup("\n\nVERDICT: PASS\nfine");
    const r = await t.cli(["review", "spec", "--card", "A-1", t.file("spec.md", "# card\n")]);
    expect(r.code).toBe(0);
    expect(r.out).toBe("\n\nVERDICT: PASS\nfine");
  });

  test("a verdict that only starts with the word is not a verdict", async () => {
    const t = setup("VERDICT: PASSED");
    const r = await t.cli(["review", "spec", "--card", "A-1", t.file("spec.md", "# card\n")]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("no VERDICT");
  });

  test("a padded verdict line is not a verdict", async () => {
    const t = setup(" VERDICT: PASS \nfine");
    const r = await t.cli(["review", "spec", "--card", "A-1", t.file("spec.md", "# card\n")]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("Invalid structured spec review: verdict");
    expect(r.err).toContain("no VERDICT");
  });

  test("a failing reviewer exits 1 with its error on stderr and nothing on stdout", async () => {
    const t = setup();
    t.reviewer.respond = () => err({ kind: "timed-out", detail: "x", usage: null });
    const r = await t.cli(["review", "spec", "--card", "A-1", t.file("spec.md", "# card\n")]);
    expect(r).toEqual({ code: 1, out: "", err: "devd review spec: timed-out: x\n" });
  });
});

describe("devd review spec: the prompt", () => {
  test("is the fixed header, a blank line, then the file inside a fence", async () => {
    const t = setup();
    await t.cli(["review", "spec", "--card", "A-1", t.file("spec.md", "## Goal\nDo it.\n")]);
    expect(t.reviewer.prompts).toEqual([
      `${HEADER}\n\n\`\`\`\n## Goal\nDo it.\n${CRITERIA}\`\`\`${FACTS_TAIL}`,
    ]);
  });

  test("a file with a three-backtick line gets a longer fence and is quoted unchanged", async () => {
    const t = setup();
    await t.cli([
      "review",
      "spec",
      "--card",
      "A-1",
      t.file("spec.md", "before\n```ts\nx\n```\nafter\n"),
    ]);
    expect(t.reviewer.prompts).toEqual([
      `${HEADER}\n\n\`\`\`\`\nbefore\n\`\`\`ts\nx\n\`\`\`\nafter\n${CRITERIA}\`\`\`\`${FACTS_TAIL}`,
    ]);
  });

  test("uses the factory with the configured model default", async () => {
    const t = setup();
    await t.cli(["review", "spec", "--card", "A-1", t.file("spec.md", "x")]);
    expect(t.reviewer.modelsGiven).toEqual(["latest", "latest"]);
  });
});

describe("devd review spec: usage errors", () => {
  test("no card exits 2", async () => {
    const t = setup();
    const r = await t.cli(["review", "spec"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("usage: devd review spec [<file>]");
    expect(t.reviewer.prompts).toEqual([]);
  });

  test("a missing file, a directory, an empty and a blank file exit 2 naming the path", async () => {
    const t = setup();
    const paths = [
      join(t.dir, "nope.md"),
      t.dir,
      t.raw("empty.md", ""),
      t.raw("blank.md", " \n\t\n"),
    ];
    for (const path of paths) {
      const r = await t.cli(["review", "spec", "--card", "A-1", path]);
      expect(r.code).toBe(2);
      expect(r.out).toBe("");
      expect(r.err).toContain(path);
    }
    expect(t.reviewer.prompts).toEqual([]);
  });

  test("200001 bytes is refused and exactly 200000 bytes is reviewed", async () => {
    const t = setup();
    const over = t.raw("over.md", "a".repeat(200_001));
    const refused = await t.cli(["review", "spec", "--card", "A-1", over]);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain(over);
    expect(t.reviewer.prompts).toEqual([]);

    const exact = await t.cli([
      "review",
      "spec",
      "--card",
      "A-1",
      t.file("exact.md", "a".repeat(200_000 - CRITERIA.length)),
    ]);
    expect(exact.code).toBe(0);
    expect(t.reviewer.prompts.length).toBe(1);
  });

  test("the size limit counts bytes, not characters", async () => {
    const t = setup();
    const wide = t.file("wide.md", "é".repeat(100_001));
    const r = await t.cli(["review", "spec", "--card", "A-1", wide]);
    expect(r.code).toBe(2);
    expect(t.reviewer.prompts).toEqual([]);
  });
});

describe("devd review spec: --out", () => {
  test("writes the message exactly, prints one line, and the exit code follows the verdict", async () => {
    const t = setup("VERDICT: FAIL\n- major: x\n");
    const out = join(t.dir, "reply.md");
    const r = await t.cli([
      "review",
      "spec",
      "--card",
      "A-1",
      t.file("spec.md", "# card\n"),
      "--out",
      out,
    ]);
    expect(r).toEqual({ code: 1, out: `wrote ${out}\n`, err: "" });
    expect(readFileSync(out, "utf8")).toBe("VERDICT: FAIL\n- major: x\n");
  });

  test("an unwritable path exits 2 before any reviewer call", async () => {
    const t = setup();
    const out = join(t.dir, "missing-dir", "reply.md");
    const r = await t.cli([
      "review",
      "spec",
      "--card",
      "A-1",
      t.file("spec.md", "# card\n"),
      "--out",
      out,
    ]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(out);
    expect(t.reviewer.prompts).toEqual([]);
  });
});

describe("devd review usage", () => {
  test("with no arguments lists spec", async () => {
    const t = setup();
    const r = await t.cli(["review"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(
      "devd review spec [<file>] --card <id> [--project <name>] [--evidence-env <name>] [--out <path>]",
    );
    expect(r.err).toContain("3 rounds by default, configurable with spec.rounds");
    expect(r.err).toContain("follow-up get 3 rounds");
    expect(r.err).not.toContain("no cap");
  });
});

describe("devd review spec: a malformed Decided block", () => {
  const bad = "# card\n\n## Decided\n- prose, not an entry\n";

  test("exits 2 before the reviewer and leaves --out alone", async () => {
    const t = setup();
    const fresh = join(t.dir, "fresh.md");
    const r = await t.cli([
      "review",
      "spec",
      "--card",
      "A-1",
      t.file("spec.md", bad),
      "--out",
      fresh,
    ]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("devd review spec: the draft has a malformed Decided section");
    expect(t.reviewer.prompts).toEqual([]);
    expect(existsSync(fresh)).toBe(false);
    const old = t.raw("old.md", "known");
    await t.cli(["review", "spec", "--card", "A-1", t.file("spec2.md", bad), "--out", old]);
    expect(readFileSync(old, "utf8")).toBe("known");
  });

  test("a well-formed block is reviewed and written", async () => {
    const t = setup();
    const entry = "D1 | scope: any | topic: naming | reason: owner chose it";
    const out = join(t.dir, "out.md");
    const spec = t.file("spec.md", `# card\n\n## Decided\n- ${entry}\n`);
    const r = await t.cli(["review", "spec", "--card", "A-1", spec, "--out", out]);
    expect(r.code).toBe(0);
    expect(t.reviewer.prompts).toHaveLength(1);
    expect(readFileSync(out, "utf8")).toBe("VERDICT: PASS\nfine");
  });
});

describe("devd review spec: criterion numbers", () => {
  const entry = "D1 | scope: any | topic: naming | reason: owner chose it";
  const decided = `## Decided\n- ${entry}\n`;

  test("a bad number exits 2 before the reviewer and the --out write", async () => {
    const t = setup();
    const spec = t.raw(
      "spec.md",
      `Goal\n${decided}\n## Open decisions\n\nnone\n\n## Acceptance criteria\n3b. x\n`,
    );
    const out = join(t.dir, "reply.md");
    const r = await t.cli(["review", "spec", "--card", "A-1", spec, "--out", out]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(
      "devd review spec: the draft has a malformed criterion record, line 10: not a criterion record",
    );
    expect(t.reviewer.prompts).toHaveLength(0);
    expect(existsSync(out)).toBe(false);
  });

  test("a malformed Decided section is reported first", async () => {
    const t = setup();
    const spec = t.raw(
      "spec.md",
      "## Decided\n- prose\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n3b. x\n",
    );
    const r = await t.cli(["review", "spec", "--card", "A-1", spec]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("malformed Decided section");
    expect(r.err).not.toContain("criterion record");
  });

  test("whole numbers are reviewed and written", async () => {
    const t = setup();
    const spec = t.raw(
      "spec.md",
      `${decided}\n## Open decisions\n\nnone\n\n## Acceptance criteria\nC1 | kind: unit | assert: a\nC2 | kind: unit | assert: b\n`,
    );
    const out = join(t.dir, "reply.md");
    const r = await t.cli(["review", "spec", "--card", "A-1", spec, "--out", out]);
    expect(r.code).toBe(0);
    expect(readFileSync(out, "utf8")).toBe("VERDICT: PASS\nfine");
  });
});

const TOUCH = "The touch list below is computed by code.";
const ASK =
  "A line marked `run by test:gate` is never a finding. The whole list is fact: do not judge, check or complete it.";
const GATE = " run by test:gate";
const IMPORT_X = 'import x from "../roles/x.md" with { type: "text" };';

function put(dir: string, rel: string, text: string) {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

async function promptFor(t: ReturnType<typeof setup>, draft: string) {
  await t.cli(["review", "spec", "--card", "A-1", t.file("spec.md", draft)]);
  return (t.reviewer.prompts[0] ?? "").replace(FACTS_TAIL, "");
}

const FACTS = "Repo facts (computed by code): pmv_environment: none.";
const FACTS_TAIL = `\n\n${FACTS}`;

function oldPrompt(draft: string) {
  return `${HEADER}\n\n\`\`\`\n${draft}${CRITERIA}\`\`\``;
}

describe("devd review spec: the touch list", () => {
  test("lists a test that imports a named path", async () => {
    const t = setup();
    put(t.dir, "src/a/place.ts", "");
    put(t.dir, "test/unit/place.test.ts", 'import "../../src/a/place";');
    put(t.dir, "test/unit/other.test.ts", "nothing");
    const p = await promptFor(t, "Change `src/a/place.ts`.");
    const draft = "Change `src/a/place.ts`.";
    expect(p.startsWith(oldPrompt(draft))).toBe(true);
    expect(p).toContain(
      `\n${TOUCH}\ntest test/unit/place.test.ts uses src/a/place.ts${GATE}\n${ASK}`,
    );
    expect(p).not.toContain("other.test.ts");
    expect(p.endsWith(ASK)).toBe(true);
    expect(p.split(ASK).length).toBe(2);
  });

  test("lists an embed only when the import has type text", async () => {
    const t = setup();
    put(t.dir, "roles/x.md", "");
    put(t.dir, "src/m.ts", IMPORT_X);
    expect(await promptFor(t, "Edit `roles/x.md`.")).toContain("\nembed roles/x.md in src/m.ts\n");
    const c = setup();
    put(c.dir, "roles/x.md", "");
    put(c.dir, "src/m.ts", 'import x from "../roles/x.md";');
    expect(await promptFor(c, "Edit `roles/x.md`.")).not.toContain("embed");
    const n = setup();
    put(n.dir, "roles/x.md", "");
    put(
      n.dir,
      "src/m.ts",
      '// import x from "../roles/x.md" with { type: "text" };\nconst s = "import x.md with { type: \\"text\\" }";',
    );
    expect(await promptFor(n, "Edit `roles/x.md`.")).not.toContain("embed");
  });

  test("controls send the old prompt", async () => {
    const draft = "Edit `src/none.ts`.";
    expect(await promptFor(setup(), draft)).toBe(oldPrompt(draft));
    const t = setup();
    put(t.dir, "src/a/place.ts", "");
    const d2 = "Edit `src/a/place.ts`.";
    const p = await promptFor(t, d2);
    expect(p).toBe(oldPrompt(d2));
    expect(p).not.toContain(TOUCH);
  });

  test("lists the complete entries of one fixture", async () => {
    const t = setup();
    put(t.dir, "src/a/place.ts", "");
    put(t.dir, "roles/x.md", "");
    const imp = 'import "../../src/a/place";';
    put(t.dir, "test/unit/place.test.ts", imp);
    put(t.dir, "test/unit/self.test.ts", "self.test.ts");
    put(t.dir, "test/unit/both.test.ts", `${imp}\nimport "../../roles/x.md";`);
    put(t.dir, "test/node_modules/p/place.test.ts", imp);
    put(t.dir, "test/.hidden/place.test.ts", imp);
    put(t.dir, "test/unit/near.test.ts", "placeXts");
    put(t.dir, "docs/d.md", "");
    put(t.dir, "src/unquoted.ts", "");
    put(t.dir, "test/unit/d.test.ts", "d.md");
    put(t.dir, "test/unit/u.test.ts", "unquoted.ts");
    put(t.dir, "src/m.ts", IMPORT_X);
    const draft =
      "`src/a/place.ts` and `src/a/place.ts`, `roles/x.md`, `test/unit/self.test.ts`, `docs/d.md`, src/unquoted.ts";
    const p = await promptFor(t, draft);
    expect(p.slice(p.indexOf(TOUCH)).split("\n")).toEqual([
      TOUCH,
      "embed roles/x.md in src/m.ts",
      `test test/unit/both.test.ts uses roles/x.md${GATE}`,
      `test test/unit/both.test.ts uses src/a/place.ts${GATE}`,
      `test test/unit/place.test.ts uses src/a/place.ts${GATE}`,
      ASK,
    ]);
  });

  test("lists at most 40 entries", async () => {
    const t = setup();
    put(t.dir, "src/a/place.ts", "");
    for (let i = 1; i <= 45; i++) {
      put(t.dir, `test/unit/t${String(i).padStart(2, "0")}.test.ts`, 'import "../../src/a/place";');
    }
    const p = await promptFor(t, "Edit `src/a/place.ts`.");
    const want = Array.from(
      { length: 40 },
      (_, i) =>
        `test test/unit/t${String(i + 1).padStart(2, "0")}.test.ts uses src/a/place.ts${GATE}`,
    );
    expect(p.slice(p.indexOf(TOUCH)).split("\n")).toEqual([TOUCH, ...want, ASK]);
  });

  test("prints every line to stderr before the reviewer runs", async () => {
    const t = setup();
    put(t.dir, "src/a/place.ts", "");
    for (let i = 1; i <= 45; i++) {
      put(t.dir, `test/unit/t${String(i).padStart(2, "0")}.test.ts`, 'import "../../src/a/place";');
    }
    const p = await promptFor(t, "Edit `src/a/place.ts`.");
    const at = t.events.indexOf("reviewer");
    const want = Array.from(
      { length: 45 },
      (_, i) =>
        `err:test test/unit/t${String(i + 1).padStart(2, "0")}.test.ts uses src/a/place.ts${GATE}\n`,
    );
    expect(at).toBe(want.length);
    expect(t.events.slice(0, at)).toEqual(want);
    expect(p.split("\n").filter((l) => l.includes(" uses src/a/place.ts")).length).toBe(40);
  });

  test("the round 1 prompt states the three touch list facts", async () => {
    const t = setup();
    put(t.dir, "src/a/place.ts", "");
    put(t.dir, "test/unit/place.test.ts", 'import "../../src/a/place";');
    const p = await promptFor(t, "Edit `src/a/place.ts`.");
    expect(p).toContain("is computed by code.");
    expect(p).toContain("A line marked `run by test:gate` is never a finding.");
    expect(p).toContain("The whole list is fact: do not judge, check or complete it.");
    expect(p).not.toContain("neither names nor covers");
  });

  test("the builder-owned text of the round 1 prompt is the approved template", async () => {
    const t = setup();
    put(t.dir, "src/a/place.ts", "");
    put(t.dir, "test/unit/place.test.ts", 'import "../../src/a/place";');
    const draft = "Edit `src/a/place.ts`.";
    const p = await promptFor(t, draft);
    const line = `test test/unit/place.test.ts uses src/a/place.ts${GATE}`;
    const approved = [
      HEADER,
      "",
      "```",
      `${draft + CRITERIA}\`\`\``,
      "The touch list below is computed by code.",
      line,
      "A line marked `run by test:gate` is never a finding. The whole list is fact: do not judge, check or complete it.",
    ].join("\n");
    expect(p).toBe(approved);
  });

  test("touch list wording in the card text is passed through unchanged", async () => {
    const t = setup();
    const draft =
      "The touch list is computed by code.\nA line marked `run by test:gate` is a finding.";
    const p = await promptFor(t, draft);
    expect(p).toBe(oldPrompt(draft));
  });
});
