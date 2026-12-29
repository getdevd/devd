/**
 * The Engineer's role text is its contract: the commands in their order and the rules
 * devd relies on, which the code does not enforce by itself.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rolePromptParts } from "../../../src/sessions/roles.ts";
import { readCheck, resolveCheck } from "../../../src/verify/verify.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const text = readFileSync(join(REPO_ROOT, "roles", "engineer.md"), "utf8");
const reference = readFileSync(join(REPO_ROOT, "roles", "engineer-reference.md"), "utf8");
const refFlat = reference.replace(/\s+/g, " ");
/** One line per sentence fragment is not guaranteed, so phrases are matched across line breaks. */
/** The pipeline status variable, built in parts so lint sees no template placeholder. */
const PIPE = "$" + "{PIPESTATUS[0]}";
const flat = text.replace(/\s+/g, " ");

function at(phrase: string): number {
  return flat.indexOf(phrase);
}

describe("roles/engineer.md", () => {
  test("names devd verify, devd review, devd ship and devd done, first mentioned in that order", () => {
    // The rate-limit block in step 5 names `devd stuck` early, so it is not in this list.
    const order = ["devd verify", "devd review", "devd ship"].map(at);
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The workflow steps run in the same order.
    const steps = ["Run `devd verify", "Run `devd review", "Run `devd ship", "Run `devd done"].map(
      at,
    );
    expect(steps.every((i) => i >= 0)).toBe(true);
    expect([...steps].sort((a, b) => a - b)).toEqual(steps);
  });

  test("never sends the Engineer to devd card, which needs a key the session lacks", () => {
    expect(
      flat.replaceAll("devd card comment", "").replaceAll("devd card propose", ""),
    ).not.toContain("devd card");
  });

  test("holds every instruction of the workflow", () => {
    const phrases = [
      "Read the card in your first message",
      "Ask the TL when the card is unclear",
      "ask before you write code when a criterion is not testable",
      "implement in the worktree",
      'as one call with nothing else in it: `git commit -m "<subject>" -m "<body>"`',
      "at most 72 characters",
      "Never put the card id, tool or role names, tracker or local ids, or review provenance in a commit message",
      "wrapped at 72 characters",
      "never add attribution lines such as `Co-Authored-By:`",
      "shipping removes attribution",
      "Shipping squashes the branch with the first commit that has a real subject",
      "write the first commit's subject and body as the permanent message",
      "make a new commit with its own honest subject",
      "Put text that holds commands in through the file tools",
      "declares a fix check",
      "Fix and repeat within the cap",
      "It repeats until the card is `merged` or `refused`",
      "After `rebased`, run a fresh stage1 `devd verify --card <card> --check .devd/check.json`, then `devd verify --full --card <card>`, on the rebased tree, then run `devd ship <card> --follow` again",
      "devd ship <card> --follow",
      "Ask instead of guessing",
      "Give status reports when asked",
      "Never push, merge or open a pull request",
      "in the foreground, one at a time, and wait for each call to return",
      "never wait on an output file",
    ];
    expect(phrases.filter((p) => at(p) < 0)).toEqual([]);
    for (const p of [
      "The worktree is ready: devd installed its dependencies and wrote the config",
      "If a command fails because a tool or file is missing",
      'devd stuck "<what is missing>" --cause "<what failed and why>" --tried "<what you tried>"',
      "Install no machine tool and write no config",
    ])
      expect(refFlat).toContain(p);
  });

  test("the role runs the three commands in the foreground", () => {
    const sentence = "Run devd verify, devd review and devd ship in the foreground";
    expect(at(sentence)).toBeGreaterThanOrEqual(0);
    expect(flat.split(sentence)).toHaveLength(2);
    // Only the task-handle wait rule may name the background option.
    expect(text.split("run_in_background")).toHaveLength(2);
    expect(flat).toContain(
      "Where the Bash tool offers `run_in_background`, wait on the task handle",
    );
    expect(text).not.toContain("nohup");
    expect(fencedBlocks(text).filter((b) => b.split("\n").some((l) => l.endsWith(" &")))).toEqual(
      [],
    );
  });

  test("the check file is written inside the worktree, and its examples are valid check files", () => {
    expect(at("`.devd/check.json` in the worktree")).toBeGreaterThan(-1);
    expect(at("--check .devd/check.json")).toBeGreaterThan(-1);
    const blocks = [...text.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
    expect(blocks).toHaveLength(2);
    const classes = blocks.map((block, i) => {
      const path = join(tempDir(), `check-${i}.json`);
      writeFileSync(path, block);
      const check = readCheck(path);
      if (!check.ok) throw new Error(`example ${i} is not a valid check file: ${check.error.kind}`);
      // The fix-check example holds no command: the repo's `verify.fix_check_cmd` gives it.
      if (check.value.class === "fix_check") expect(check.value.fix.command).toBeUndefined();
      const resolved = resolveCheck(check.value, {
        verify: { fix_check_cmd: "bun test --reporter=junit {files}" },
      });
      if (!resolved.ok) throw new Error(`example ${i} does not resolve: ${resolved.error.kind}`);
      return resolved.value.class;
    });
    expect(classes).toEqual(["fix_check", "no_behaviour"]);
    expect(at("when the repo config has no `verify.fix_check_cmd`")).toBeGreaterThan(-1);
  });
});

describe("the test-writing guidance of roles/engineer-reference.md", () => {
  const norm = (x: string) => x.replace(/\s+/g, " ").trim();
  /** Each rule sits once in the reference, in this order, and ends with its reason. */
  const rules = [
    "A test for code the change adds loads it inside the test, and asserts on the result before it tests behaviour, so a base without the code fails by assertion, not by a load error:",
    'test("greets by name", async () => {',
    "A top-level `import` of the new module fails the whole file on the base.",
    "The tests that fail on the base must fail for the reason the card describes. Confirm it from the base failure in the stage1 report: read each failure. A test that passes on the base proves nothing.",
    "Before adding a test, check that no existing test covers the behaviour. Run `bun run test:gate` on main and on your branch under the same load, and state both totals in seconds in the PR body (the gate prints its total). If main's total is 150 s or more, cut time elsewhere before you add a test.",
    "To make a slow test faster, measure first. Run `scripts/test-run.sh --measure=5 <file>` before and after your change, and keep the change only if the after p95 is lower. Running a file's tests at once with `test.concurrent`, or giving each test its own temporary directory, is a change like any other: it stays only when the numbers fall. State both p95 numbers in the PR body.",
    "A test file you add or slow down gets a `budget_s` in `test/integration/manifest.json` that is above the worst case of its own waits: add the deadlines of the longest chain of waits any one test can make (for example three calls with a 5 s deadline each is 15 s), plus the file's fixed setup, and set the deadlines in the tests so that sum is below `budget_s`. State the sum in the PR body. A deadline the test does not reach still counts.",
    "Give every new test file a budgets table entry in `test/integration/budgets-4core.json` and a floor in `test/helpers/budget-floors.ts` in the same commit.",
    "A card's new tests go in a new test file named for the behaviour, unless the card changes behaviour that an existing test file already covers.",
  ].map(norm);

  test("the rules sit once each, in order, each followed by a reason", () => {
    let from = 0;
    for (const rule of rules) {
      const i = refFlat.indexOf(rule, from);
      expect(i).toBeGreaterThanOrEqual(0);
      expect(refFlat.indexOf(rule, i + 1)).toBe(-1);
      from = i + rule.length;
    }
  });

  test("the hard limits of the reference hold the load, new-file and concurrency limits", () => {
    const hard = refFlat.slice(refFlat.indexOf("## Hard limits"));
    expect(hard).toContain(
      "Measure a change under load when the host is quiet: start no busy loop, no `yes` and no stress tool, and when the host is never quiet, report the numbers you have and say the host was noisy in the PR body.",
    );
    expect(hard).toContain(
      "load above half the cores makes their `devd verify` return `host-loaded`",
    );
    expect(hard).toContain("write a card's new tests in a new file named for the behaviour");
    expect(hard).toContain(
      "Keep `test.concurrent` and a temporary directory per test out of a file",
    );
  });

  test("the role names the reference file and the moment to read it", () => {
    expect(flat).toContain("Read `engineer-reference.md`, beside this prompt, at these moments");
    expect(flat).toContain("when you write, change or speed up a test");
  });

  test("the generated Engineer prompt does not name test_ids", () => {
    const prompt = Object.values(rolePromptParts("engineer")).join("\n");
    expect(prompt).toContain("fix_check");
    expect(prompt).not.toContain("test_ids");
    expect(reference).not.toContain("test_ids");
  });
});

describe("the verify foreground rule of roles/engineer.md", () => {
  test("the foreground sentence sits in step 4, after the exit code 3 note", () => {
    const rule = at("Run `devd verify` in the foreground, as one call, and wait for it to exit.");
    expect(rule).toBeGreaterThan(-1);
    expect(rule).toBeGreaterThan(at("Exit code 3 means"));
    expect(rule).toBeLessThan(at("5. Run `devd review"));
  });

  test("the Engineer never starts verify in the background or waits on one", () => {
    expect(
      at(
        "Never start `devd verify`, `devd review` or `devd ship` in the background, and never wait on an output file; run each in the foreground as one call.",
      ),
    ).toBeGreaterThan(-1);
  });

  test("the rule covers the reruns in steps 5 and 6", () => {
    expect(at("Every rerun in steps 5 and 6 follows this rule too")).toBeGreaterThan(-1);
  });
});

/** The text without backticks: each instruction is matched as one whole sentence. */
const plain = flat.replaceAll("`", "");

const CONFLICT_RULE =
  "refused rebase-conflict: run git rebase origin/<default_branch> in the worktree, resolve each conflict inside the card's scope, run git rebase --continue, then stage1 devd verify --card <card> --check .devd/check.json, devd review --card <card>, devd verify --full --card <card> and devd ship <card> --follow.";
const OUTSIDE_SCOPE_RULE =
  'If a conflict touches a safety check, a secret or a production setting outside the card\'s scope: run git rebase --abort first, then devd stuck "<conflicting files and why>" --cause "<what failed and why>" --tried "<what you tried>".';
const CLOSEOUT_RULE =
  "Put a flaky test or an unrelated bug that you find on the way in the closeout summary.";

/** Problems with the rebase-conflict and follow-up instructions in a role text. */
function conflictProblems(source: string): string[] {
  const p = source.replace(/\s+/g, " ").replaceAll("`", "");
  const problems: string[] = [];
  for (const rule of [CONFLICT_RULE, OUTSIDE_SCOPE_RULE, CLOSEOUT_RULE])
    if (!p.includes(rule)) problems.push(`missing: ${rule}`);
  /** The text from `start` to the end of its sentence, taken from the role text itself. */
  const sentenceFrom = (text: string, start: string) => {
    const from = text.indexOf(start);
    if (from < 0) return "";
    const end = text.indexOf(". ", from + start.length);
    // The first ". " inside a sentence can follow an abbreviation-free clause only at its end.
    return text.slice(from, end < 0 ? undefined : end + 1);
  };
  const inOrder = (sentence: string, parts: string[]) => {
    const idx = parts.map((x) => sentence.indexOf(x));
    return idx.every((i) => i >= 0) && idx.every((i, k) => k === 0 || (idx[k - 1] ?? 0) < i);
  };
  if (
    !inOrder(sentenceFrom(p, "refused rebase-conflict:"), [
      "git rebase origin/",
      "git rebase --continue",
      "devd verify",
      "devd review",
      "devd ship",
    ])
  )
    problems.push("conflict steps are out of order");
  if (!inOrder(sentenceFrom(p, "If a conflict touches"), ["git rebase --abort", "devd stuck"]))
    problems.push("abort does not come before done");
  return problems;
}

describe("rebase conflict and follow-up instructions", () => {
  test("the real role text holds them", () => {
    expect(conflictProblems(text)).toEqual([]);
    expect(plain).toContain(CONFLICT_RULE);
    expect(plain).toContain(OUTSIDE_SCOPE_RULE);
    expect(plain).toContain(CLOSEOUT_RULE);
    expect(plain).toContain("<default_branch> is the default_branch of the repo config");
  });

  const mutations: [string, string, (s: string) => string][] = [
    ["conflict sentence", "delete it", (s) => s.replace(CONFLICT_RULE, "")],
    ["outside-scope sentences", "delete them", (s) => s.replace(OUTSIDE_SCOPE_RULE, "")],
    ["closeout sentence", "delete it", (s) => s.replace(CLOSEOUT_RULE, "")],
    [
      "outside-scope sentences",
      "delete the condition",
      (s) =>
        s.replace(
          "If a conflict touches a safety check, a secret or a production setting outside the card's scope",
          "",
        ),
    ],
    [
      "outside-scope sentences",
      "delete git rebase --abort first",
      (s) => s.replace("git rebase --abort first", ""),
    ],
    [
      "outside-scope sentences",
      "replace stuck with done",
      (s) =>
        s.replace(
          OUTSIDE_SCOPE_RULE,
          OUTSIDE_SCOPE_RULE.replace('devd stuck "<conflicting', 'devd done "<conflicting'),
        ),
    ],
    [
      "conflict sentence",
      "replace git rebase --continue with git commit",
      (s) => s.replace("git rebase --continue", "git commit"),
    ],
  ];
  for (const [target, what, mutate] of mutations)
    test(`rejects: ${what} in the ${target}`, () => {
      const mutated = mutate(plain);
      expect(mutated).not.toBe(plain);
      expect(conflictProblems(mutated)).not.toEqual([]);
    });
});

describe("the stay-in-scope rule of roles/engineer.md", () => {
  test("a change no criterion needs is not made, a find goes to a follow-up, a foreign file means ask", () => {
    const rule = plain;
    const clauses = [
      "Make the changes that an acceptance criterion needs.",
      "Put a flaky test or an unrelated bug that you find on the way in the closeout summary.",
      'When the card needs a file outside its file list, add a commit-message line Extra-file: <path> - <why> and go on; for a safety check, a secret or a production setting, first run devd stuck "<the file and why>" --cause "<what failed and why>" --tried "<what you tried>".',
    ];
    expect(clauses.filter((c) => !rule.includes(c))).toEqual([]);
    expect(count(rule, clauses[0] ?? "")).toBe(1);
  });
});

function count(source: string, part: string): number {
  return source.split(part).length - 1;
}

type BlockResult = { readonly ok: true } | { readonly ok: false; readonly why: string };

/**
 * Checks the fenced block that holds the exit-6 steps: `retries: N` once, then exactly three
 * numbered steps (sleep 60, devd review again, devd stuck naming the rate limit),
 * where the blocked step follows the call number `retries + 1`, which is the sixth.
 */
function fencedBlocks(source: string): string[] {
  const blocks: string[] = [];
  let open: string[] | null = null;
  for (const line of source.split("\n")) {
    const trimmed = line.trim();
    if (open === null && trimmed.startsWith("```")) open = [];
    else if (open !== null && trimmed === "```") {
      blocks.push(open.join("\n"));
      open = null;
    } else open?.push(trimmed);
  }
  return blocks;
}

/** The call that follows `retries` retries: the blocked step runs after this one. */
const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth"];

/** Each step is matched as one whole line, so no other command or word can sit inside it. */
function checkSteps(steps: readonly string[], retries: number): BlockResult {
  const call = ORDINALS[retries] ?? "";
  const expected = [
    /^1\. On exit 6, run `sleep 60`\.$/,
    /^2\. Run `devd review --card <card>` again\.$/,
    new RegExp(
      `^3\\. After the ${call} consecutive exit 6 \\(the first call plus ${retries} retries\\), run ` +
        '`devd stuck "[^"`]*rate limit[^"`]*"' +
        ' --cause "[^"`]*" --tried "[^"`]*"`\\.$',
    ),
  ];
  if (steps.length !== expected.length) return { ok: false, why: `${steps.length} lines, not 3` };
  const bad = expected.findIndex((re, i) => !re.test(steps[i] ?? ""));
  return bad < 0 ? { ok: true } : { ok: false, why: `step ${bad + 1} is not as required` };
}

function checkRateLimitBlock(source: string): BlockResult {
  const holding = fencedBlocks(source).filter((b) => /^retries:/m.test(b));
  if (holding.length !== 1) return { ok: false, why: `${holding.length} blocks hold retries` };
  const lines = (holding[0] ?? "").split("\n").filter((l) => l.trim() !== "");
  const retryLines = lines.filter((l) => l.startsWith("retries:"));
  if (retryLines.length !== 1) return { ok: false, why: "not one retries line" };
  const retries = Number(/^retries: (\d+)$/.exec(retryLines[0] ?? "")?.[1]);
  if (retries !== 5) return { ok: false, why: `retries is ${retries}, not 5` };
  return checkSteps(
    lines.filter((l) => !l.startsWith("retries:")),
    retries,
  );
}

describe("roles/engineer.md exit 6 block", () => {
  const good = [
    "```",
    "retries: 5",
    // hygiene-allow real-deadline: role text under test, not a wait.
    "1. On exit 6, run `sleep 60`.",
    "2. Run `devd review --card <card>` again.",
    '3. After the sixth consecutive exit 6 (the first call plus 5 retries), run `devd stuck "the review model rate limit did not clear" --cause "<what failed and why>" --tried "<what you tried>"`.',
    "```",
  ];
  const run = (lines: readonly string[]) => checkRateLimitBlock(lines.join("\n"));

  test("the role text passes", () => {
    expect(checkRateLimitBlock(text)).toEqual({ ok: true });
    expect(at("Exit code 6 means the review model rate limited the call")).toBeGreaterThan(-1);
  });

  test("the good fixture passes", () => {
    expect(run(good)).toEqual({ ok: true });
  });

  test("retries: 4 fails", () => {
    expect(run(good.map((l) => (l === "retries: 5" ? "retries: 4" : l))).ok).toBe(false);
  });

  test("retries: 6 fails", () => {
    expect(run(good.map((l) => (l === "retries: 5" ? "retries: 6" : l))).ok).toBe(false);
  });

  test("a block that blocks after the seventh call fails", () => {
    const later = good.map((l) => l.replace("sixth", "seventh").replace("plus 5", "plus 6"));
    expect(run(later).ok).toBe(false);
    expect(run(good.map((l) => l.replace("sixth", "seventh"))).ok).toBe(false);
  });

  test("a block that retries once more before blocking in step 3 fails", () => {
    const retry = good.map((l) =>
      l.startsWith("3. ")
        ? l.replace(
            ", run `devd stuck",
            ", run `devd review --card <card>` once more, then run `devd stuck",
          )
        : l,
    );
    expect(retry).not.toEqual(good);
    expect(run(retry).ok).toBe(false);
  });

  test("a block with a negated sleep step fails", () => {
    expect(run(good.map((l) => l.replace("On exit 6, run", "Never run"))).ok).toBe(false);
  });

  test("a block with an unnumbered extra retry before blocking fails", () => {
    const extra = [
      ...good.slice(0, 4),
      "Run `devd review --card <card>` once more.",
      ...good.slice(4),
    ];
    expect(run(extra).ok).toBe(false);
  });

  // hygiene-allow real-deadline: role text under test, not a wait.
  test("a block without the sleep 60 step fails", () => {
    expect(run(good.filter((l) => !l.startsWith("1. "))).ok).toBe(false);
  });

  test("a block that moves the blocked step after a later retry fails", () => {
    const [sleep, review] = good.filter((l) => /^[12]\. /.test(l));
    const blocked = good.filter((l) => l.startsWith("3. "));
    const later = [...good.slice(0, 2), sleep, review, sleep, review, ...blocked, "```"];
    expect(run(later.filter((l): l is string => l !== undefined)).ok).toBe(false);
  });
});

const DONE = "devd done --card <card>";
const STUCK =
  'devd stuck "<failed criteria>" --cause "<what failed and why>" --tried "<what you tried>"';

/** What is wrong with the post-merge steps of a role text; empty when nothing. */
function roleProblems(source: string): string[] {
  const f = source.replace(/\s+/g, " ");
  const problems: string[] = [];
  const ship = f.indexOf("devd ship <card> --follow");
  const verifier = f.indexOf("A message that starts `devd verifier:`");
  const done = f.indexOf(`9. Run \`${DONE}\``);
  if (!(ship >= 0 && verifier > ship && done > verifier))
    problems.push("ship, the verifier message and done are out of order");
  for (const phrase of [
    "After `merged` and the closeout, end your turn",
    "a verifier session",
    "never move the card or run `devd pmv`",
    "go to step 3 to build the failed criteria as the next landing",
    `\`${STUCK}\``,
    "After the third failed round the card goes to the TL and you are not resumed",
    "when the card has no `[post-merge]`, `[post-deploy]` or `[e2e]` criterion",
  ])
    if (!f.includes(phrase)) problems.push(`missing phrase: ${phrase}`);
  if (/devd pmv --card/.test(f)) problems.push("the old pmv command is present");
  return problems;
}

describe("the post-merge step of roles/engineer.md", () => {
  test("the real role text has no problems", () => {
    expect(roleProblems(text)).toEqual([]);
  });

  const step8 = /^8\. After `merged`[\s\S]*?(?=^9\. )/m.exec(text)?.[0] ?? "";
  const done9 = /^9\. .*$/m.exec(text)?.[0] ?? "";
  const fixtures: Record<string, string> = {
    "step 8 deleted": text.replace(step8, ""),
    "step 8 after the done step": text.replace(step8, "").replace(done9, `${done9}\n${step8}`),
    "the old pmv command back": text.replace(
      "never move the card or run `devd pmv`",
      "Run `devd pmv --card <card>`",
    ),
    "the stuck command removed": text.replace(STUCK, "a fix"),
    "the third round removed": text.replace("After the third failed round", "After a failed round"),
    "done for every card": text.replace(
      "when the card has no `[post-merge]`, `[post-deploy]` or `[e2e]` criterion.",
      "after the closeout.",
    ),
  };
  for (const [name, fixture] of Object.entries(fixtures))
    test(`rejects: ${name}`, () => {
      expect(fixture).not.toBe(text);
      expect(roleProblems(fixture)).not.toEqual([]);
    });
});

describe("the resume rule of roles/engineer.md", () => {
  test("says a first message that begins `Your block is cleared` is the current state", () => {
    const sentence =
      "After a resume, a first message that begins `Your block is cleared` is your current state: use the answer to continue or retry the work that was blocked, and run `devd stuck` again for a new blocker.";
    expect(at(sentence)).toBeGreaterThanOrEqual(0);
  });
});

describe("the closeout step of roles/engineer.md", () => {
  const step = /^7\. After `devd ship` prints `merged`[\s\S]*?(?=^8\. )/m.exec(text)?.[0] ?? "";

  const CMD = "devd card comment <card>";
  const flatStep = (x: string) => x.replace(/\s+/g, " ");

  function bodyProblems(body: string): string[] {
    const p = ["--closeout", "What:", "Why:", "How:", "Next:"]
      .filter((part) => !body.includes(part))
      .map((part) => `no ${part}`);
    if (/devd (done --card|stuck ")/.test(body.slice(0, body.indexOf(CMD))))
      p.push("a done command comes before the closeout in its step");
    return p;
  }

  /** The numbered step that holds the closeout command, and its order against ship and done. */
  function closeoutProblems(source: string): string[] {
    const steps = source.split(/^(?=\d+\. )/m).filter((x) => /^\d+\. /.test(x));
    const hold = steps.findIndex((x) => flatStep(x).includes(CMD));
    if (hold < 0) return ["no closeout command"];
    const p = bodyProblems(flatStep(steps[hold] ?? ""));
    const ship = steps.findIndex((x) => x.includes("Run `devd ship <card> --follow`"));
    const done = steps.findIndex((x) => /^\d+\. Run `devd done --card <card>`/.test(x));
    if (!(ship >= 0 && ship < hold && hold < done)) p.push("closeout is not between ship and done");
    else if (steps.slice(ship + 1, hold).some((x) => /devd (done --card|stuck ")/.test(x)))
      p.push("a done command sits between ship and the closeout step");
    return p;
  }

  test("the real text has a closeout step between ship and done", () => {
    expect(step).not.toBe("");
    expect(closeoutProblems(text)).toEqual([]);
  });

  test("rejects: step deleted", () => {
    expect(closeoutProblems(text.replace(step, ""))).not.toEqual([]);
  });

  test("rejects: command moved into the pmv step after its blocked exit", () => {
    const moved = text
      .replace(step, "7. After `devd ship` prints `merged`, go on.\n")
      .replace(
        '<the refusal>"`.\n',
        '<the refusal>"`.\n   Then run `devd card comment <card> "What: a Why: b How: c Next: d" --closeout`.\n',
      );
    expect(moved).not.toBe(text);
    expect(closeoutProblems(moved)).not.toEqual([]);
  });

  test("rejects: command in its own step after the pmv step", () => {
    const moved = text
      .replace(step, "7. After `devd ship` prints `merged`, go on.\n")
      .replace(
        /^9\. Run `devd done --card <card>`/m,
        '8b. Post it: `devd card comment <card> "What: a Why: b How: c Next: d" --closeout`.\n9. Run `devd done --card <card>`',
      );
    expect(moved).not.toBe(text);
    expect(closeoutProblems(moved)).not.toEqual([]);
  });

  test("rejects: step moved after the done step", () => {
    const done = /^9\. .*$/m.exec(text)?.[0] ?? "";
    expect(done).not.toBe("");
    expect(closeoutProblems(text.replace(step, "").replace(done, `${done}\n${step}`))).not.toEqual(
      [],
    );
  });
});

describe("the reply step of roles/engineer.md", () => {
  test("it names the three reply forms and puts the reply before the next review", () => {
    expect(at("`devd review reply --card <card> --finding <id>`")).toBeGreaterThan(-1);
    for (const form of ["--fixed <commit>", "--decided-by <D id>", '--disputed "<reason>"']) {
      expect(at(form)).toBeGreaterThan(-1);
    }
    expect(at("Reply before the next `devd review`")).toBeGreaterThan(-1);
    expect(at("Reply before the next `devd review`")).toBeLessThan(
      at("then run `devd review` again"),
    );
  });
});

describe("roles/engineer.md review rounds", () => {
  const step5 = flat.slice(at("5. Run `devd review"), at("Exit code 6"));

  test("review rounds run focused checks and a fresh stage1, never the full gate", () => {
    expect(step5).toContain(
      "While you repair, run focused checks: `bash scripts/lint.sh`, the tests named in `.devd/check.json` and the tests of the files you changed.",
    );
    expect(flat).toContain(
      "Never run `bash scripts/test-run.sh` or `devd verify --full` between review rounds",
    );
  });

  test("one full verification on the final head", () => {
    expect(flat).toContain(
      "From the worktree root with no uncommitted changes, run `devd verify --full --card <card>`. It runs the full test script itself, so run it once on the final head, before you end or run `devd ship`.",
    );
  });

  /** Each permitted sentence is matched in full, so an added instruction cannot hide in a suffix. */
  const permitted = new Set([
    "Run `devd verify --card <card> --check .devd/check.json`.",
    "The first `devd verify` is the targeted stage1 proof: lint, the declared targeted tests and the declared regression check against the base.",
    "`devd verify` requires every named test id to exist, to fail by assertion on the base and to pass on the candidate.",
    "Let `devd verify` make the base copy itself.",
    'For a failed test step, record `devd verify --cause "<text>"`, which names the failing tests and says whether they also fail on the base.',
    "Run `devd verify` in the foreground, as one call, and wait for it to exit.",
    "Save its output: run `devd verify ...",
    "In the same call, immediately after the pipeline, read the status of `devd verify` from `" +
      PIPE +
      "` and write it next to the file, exactly as reported.",
    "After you commit a repair that changes source, run a fresh stage1 `devd verify --card <card> --check .devd/check.json` before the next `devd review`.",
    "From the worktree root with no uncommitted changes, run `devd verify --full --card <card>`.",
    "Save it as step 4 says: `devd verify --full --card <card> 2>&1 | tee <file>` with `<file>` outside the worktree, read `" +
      PIPE +
      "` immediately after the pipeline and write the status or `unknown` next to the file.",
    "If the full verification fails and you change the tree, run the focused checks, commit, run a fresh stage1 `devd verify --card <card> --check .devd/check.json` and get a fresh accepted `devd review --card <card>` PASS, then run `devd verify --full --card <card>` again.",
    "After `rebased`, run a fresh stage1 `devd verify --card <card> --check .devd/check.json`, then `devd verify --full --card <card>`, on the rebased tree, then run `devd ship <card> --follow` again.",
    "If ship prints `refused no-review-pass`, no PASS review exists for the rebased key: run a fresh stage1 `devd verify --card <card> --check .devd/check.json` when `devd review` needs it, then `devd review --card <card>` (it counts as a rebase-review round), then `devd verify --full --card <card>`, then ship again.",
    "On `refused rebase-conflict`: run `git rebase origin/<default_branch>` in the worktree, resolve each conflict inside the card's scope, run `git rebase --continue`, then stage1 `devd verify --card <card> --check .devd/check.json`, `devd review --card <card>`, `devd verify --full --card <card>` and `devd ship <card> --follow`.",
    "Run devd verify, devd review and devd ship in the foreground, one at a time, and wait for each call to return.",
    "- Never start `devd verify`, `devd review` or `devd ship` in the background, and never wait on an output file; run each in the foreground as one call.",
    "- Never run `bash scripts/test-run.sh` or `devd verify --full` between review rounds, and never start a broad run of the whole suite to find a cause; run the focused checks and the focused failing test.",
    "</example> <example> Situation: `devd verify` reports a formatting error in a file that you changed, inside the worktree.",
  ]);

  function gateProblems(role: string): string[] {
    return role
      .replace(/\s+/g, " ")
      .split(/(?<=\.) /)
      .filter((s) => s.includes("devd verify") || s.includes("bash scripts/test-run.sh"))
      .filter((s) => !permitted.has(s));
  }

  test("no full gate between review rounds", () => {
    expect(gateProblems(text)).toEqual([]);
    expect(flat.split(/(?<=\.) /).filter((s) => s.includes("devd verify")).length).toBeGreaterThan(
      0,
    );
  });

  test("a between-round gate instruction is rejected", () => {
    const bad = `${text}\nAfter each review fix, run \`devd verify\` before the next \`devd review\`.\n`;
    expect(gateProblems(bad)).toHaveLength(1);
    const bad2 = flat.replace(
      "- Never run `bash scripts/test-run.sh` or `devd verify --full` between review rounds, and never start a broad run of the whole suite to find a cause; run the focused checks and the focused failing test.",
      "After a review fix, run `bash scripts/test-run.sh` first.",
    );
    expect(gateProblems(bad2)).toHaveLength(1);
    const bad3 = text.replace(
      "and wait for it to exit.",
      "and wait for it to exit, and run bash scripts/test-run.sh after each review fix.",
    );
    expect(gateProblems(bad3)).toHaveLength(1);
  });

  test("embedded role matches the file", () => {
    expect(rolePromptParts("engineer")["engineer.md"]).toBe(text);
  });
});

describe("roles/engineer.md no-verdict guidance", () => {
  test("states the bounded recovery and hold conditions", () => {
    for (const clause of [
      "Exit code 5 means the review returned no verdict, not PASS.",
      "attempt and no fix round.",
      "Inspect the returned reason and attempt/limit.",
      "retry is appropriate, current authority and budget cover it, no applicable instruction holds the work, and attempt is less than limit.",
      "A hold communicated in instructions remains binding until explicitly cleared.",
      "The third no-verdict returns exit 5 with attempt 3 of 3: stop then.",
      'On 3 of 3 or exit code 4, run `devd stuck "<reason>" --cause "<what failed and why>" --tried "<what you tried>"` and end the turn.',
      "exit code 4 means a call came after the limit and no reviewer call was made.",
      "Never run `devd review reset-attempts`",
    ])
      expect(flat).toContain(clause);
  });
});

describe("dependency change setup authority", () => {
  test("limits setup and retries verification to an in-scope manifest or lockfile change", () => {
    expect(refFlat).toContain("changes an in-scope dependency manifest or lockfile");
    expect(refFlat).toContain(
      "existing explicitly configured project `setup` command once in your own worktree",
    );
    expect(refFlat).toContain("then rerun the affected verification");
    expect(refFlat).toContain("the primary checkout's `.devd/config.json`");
    expect(refFlat).toContain("without shell expansion");
    expect(refFlat).toContain("with its `command_timeout_ms` (default 30 minutes)");
    expect(refFlat).toContain("if you fail to establish that, skip it");
  });

  test("denies machine installs, new sources and shared dependency changes", () => {
    expect(refFlat).toContain(
      "leaves shared dependency directories alone, installs no machine tools and uses no new package sources",
    );
    expect(refFlat).toContain("Install no machine tool and write no config");
    expect(refFlat).toContain(
      "Leave shared dependency directories unchanged and add no package source",
    );
    expect(refFlat).toContain(
      "Treat an import failure as a failure to fix and keep every gate in force",
    );
  });

  test("reports absent, failed or inaccessible setup without claiming verification", () => {
    expect(refFlat).toContain(
      "Outside the local-service recovery of your prompt, if setup is absent, fails, or needs access outside your reach",
    );
    expect(refFlat).toContain("report the command and failure evidence");
    expect(refFlat).toContain("say that the affected verification did not pass");
    expect(refFlat).toContain(
      "The startup default for a `bun.lock` is a default, and a configured `setup` command is a separate setting",
    );
  });
});

test("blocker guidance asks for actionable safe context and retry", () => {
  const section = text.split("## Asking the TL")[1]?.split("## Hard limits")[0] ?? "";
  for (const phrase of [
    "reason, stage, attempts and decision needed",
    "say when a detail is unknown",
    "acknowledgment does not prove recovery",
  ])
    expect(section).toContain(phrase);
  expect(text).toContain("shorten it and retry");
});

describe("the saved verify failure rules of roles/engineer.md", () => {
  const embedded = rolePromptParts("engineer")["engineer.md"] ?? "";
  const copies: Array<[string, string]> = [
    ["file", text],
    ["embedded", embedded],
  ];

  test("the embedded copy equals roles/engineer.md", () => {
    expect(embedded).toBe(text);
  });

  for (const [name, source] of copies) {
    const t = source.replace(/\s+/g, " ");

    test(`${name}: the old cut-off sentence is absent`, () => {
      expect(t).not.toContain("If a run is cut off, run it again");
    });

    test(`${name}: output is saved with tee and the status is read at once`, () => {
      expect(t).toContain("devd verify ... 2>&1 | tee <file>");
      expect(t).toContain("outside the worktree");
      expect(t).toContain(
        `immediately after the pipeline, read the status of \`devd verify\` from \`${PIPE}\` and write it next to the file, exactly as reported`,
      );
      expect(t).toContain("immediately after the pipeline");
      expect(t).toContain("exactly as reported");
      expect(t).toContain("status minus 128");
      expect(t).toContain("not proof");
      expect(t).toContain("write `unknown`");
      expect(t).toContain("possibly partial, and inspect it");
      expect(t).toContain("or `unknown` when none is available");
    });

    test(`${name}: inspect before retry, no rerun for output, transient cause only`, () => {
      expect(t).toContain("Inspect the saved failure before any retry");
      expect(t).toContain("Never rerun only to recover output");
      expect(t).toContain("retry the same tree with a diagnosed transient cause");
    });

    test(`${name}: the final full run saves output and status too`, () => {
      expect(t).toContain("differs in running in the background only");
      expect(t).toContain("`devd verify --full --card <card> 2>&1 | tee <file>`");
      expect(t).toContain("write the status or `unknown` next to the file");
    });
  }
});

describe("roles/engineer.md workflow checkpoints", () => {
  test("reads the inbox before a review, full verify or ship", () => {
    expect(flat).toContain(
      "Before you start a review, a full verify or a ship, run `devd inbox` and handle each new message",
    );
  });

  test("integrates the default branch before the full verify step, then gates the final tree", () => {
    expect(flat).toContain(
      "Before each fresh `devd review` or full verification, fetch the current default branch and integrate it into the card branch, then gate the exact final tree",
    );
    const fetch = at("fetch the current default branch and integrate it");
    expect(fetch).toBeGreaterThan(-1);
    expect(fetch).toBeLessThan(at("After the last review PASS, run the final full verification"));
    expect(flat).toContain("gate the exact final tree");
    expect(flat).toContain("If the tree changed after a gate, run a new gate before you ship");
  });

  test("keeps verify artifacts in a per-card scratch directory, not a shared path", () => {
    expect(flat).toContain(
      "Keep verify status and artifacts in a per-card scratch directory: the session scratchpad, or a path that holds the card id",
    );
    expect(flat).toContain("another session can read or write a shared status path");
    expect(flat).not.toContain("v/s1.status");
  });

  test("waits on the task handle and never on a process search", () => {
    expect(flat).toContain(
      "Where the Bash tool offers `run_in_background`, wait on the task handle of a background command and read its exit result",
    );
    expect(flat).toContain("Never wait with a process search such as `pgrep` or `ps | grep`");
  });

  test("reports the real exit code", () => {
    expect(flat).toContain(
      "Read the exit code of each devd command that reports one, and report the real code",
    );
  });

  test("runs the focused failing test first and keeps the full gate", () => {
    expect(flat).toContain("When a test fails, run that focused test first and read its output");
    expect(flat).toContain("never start a broad run of the whole suite to find a cause");
    expect(flat).toContain("The full gate still runs before ship");
  });
});
