import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { claudeReviewerWith } from "../../../src/sessions/claude/reviewer.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { criterionRecord } from "../../helpers/criteria.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { fakeSpecGit } from "../../helpers/fake-spec-git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const card = (...criteria: string[]) =>
  `# card\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\n${criteria.map((c, i) => criterionRecord(i + 1, c)).join("\n")}\n`;

const load = () => import("../../../src/cli/review-spec-slow.ts").catch(() => null);

const ruleOf = (file: string, n: number): string => {
  const lines = readFileSync(join(import.meta.dir, "../../..", file), "utf8").split("\n");
  const from = lines.findIndex((l) => l.startsWith("## Writing criteria"));
  const rules = from < 0 ? lines : lines.slice(from);
  return rules.find((l) => l.startsWith(`${n}. `)) ?? "";
};

describe("role text", () => {
  test("rule 7 of tl-reference and rule 6 of em tag the gate criterion", () => {
    const rules: [string, number][] = [
      ["roles/tl-reference.md", 7],
      ["roles/em-reference.md", 6],
    ];
    for (const [file, n] of rules) {
      const rule = ruleOf(file, n);
      expect(rule).toContain("gate criterion reads");
      expect(rule).toContain('reads "[pre-merge] the gate time');
    }
  });

  test("em rule 2 names the field", () => {
    const rule = ruleOf("roles/em-reference.md", 2);
    expect(rule).toContain("untagged_slow_criteria");
  });
});

describe("reply schema and prompt", () => {
  test("the schema declares an array of integers", async () => {
    const mod = await load();
    expect(mod?.SPEC_REPLY_SCHEMA).toBeDefined();
    const prop = mod?.SPEC_REPLY_SCHEMA.properties.untagged_slow_criteria;
    expect(prop?.type).toBe("array");
    expect(prop?.items.type).toBe("integer");
    expect(mod?.SPEC_REPLY_SCHEMA.properties.review_text.type).toBe("string");
    expect(mod?.SPEC_REPLY_SCHEMA.required).toEqual([
      "verdict",
      "review_text",
      "untagged_slow_criteria",
      "real_run_criteria",
      "long_wait_criteria",
      "beyond_title_criteria",
    ]);
  });

  test("the prompt names the field and the three triggers", async () => {
    const mod = await load();
    expect(mod?.SLOW_ASK).toBeDefined();
    const ask = mod?.SLOW_ASK ?? "";
    expect(ask).toContain("untagged_slow_criteria");
    expect(ask).toContain("gate time");
    expect(ask).toContain("against main");
    expect(ask).toContain("a live call");
    expect(ask).toContain("more than 2 min");
  });
});

describe("withSlowFindings", () => {
  const msg = "VERDICT: PASS\nfine";
  const reply = (list: unknown) => ({ untagged_slow_criteria: list });

  test("a listed [unit] criterion fails and is named", async () => {
    const mod = await load();
    expect(mod?.withSlowFindings).toBeDefined();
    for (const three of ["[unit] c"]) {
      const out = mod?.withSlowFindings(msg, reply([3]), card("[unit] a", "[unit] b", three)) ?? "";
      expect(out.startsWith("VERDICT: FAIL")).toBe(true);
      expect(out).toContain("criterion 3 is slow");
      expect(out).not.toContain("untagged_slow_criteria");
    }
  });

  test("a [pre-merge] criterion and an unknown number are dropped", async () => {
    const mod = await load();
    expect(mod?.slowField).toBeDefined();
    const text = card("[unit] a", "[unit] b", "[pre-merge] c", "[unit] d covers: 3");
    const field = mod?.slowField(reply([3, 99]), text);
    expect(field).toEqual([]);
    const out = mod?.withSlowFindings(msg, reply([3, 99]), text) ?? "";
    expect(out.startsWith("VERDICT: PASS")).toBe(true);
    expect(out).not.toContain("is slow");
  });

  test("a field of the wrong type is ignored, a control fails", async () => {
    const mod = await load();
    const text = card("[unit] a", "[unit] b", "[unit] c");
    expect(mod?.withSlowFindings(msg, reply([3]), text).startsWith("VERDICT: FAIL")).toBe(true);
    for (const bad of [["3"], 3, [3.5], [3, "x"], [3, 3.5]]) {
      expect(mod?.slowField(reply(bad), text)).toEqual([]);
      expect(mod?.withSlowFindings(msg, reply(bad), text).startsWith("VERDICT: PASS")).toBe(true);
    }
  });

  test("a line in the message text is not read as the field", async () => {
    const mod = await load();
    const text = card("[unit] a", "[unit] b", "c");
    const body = `${msg}\nuntagged_slow_criteria: [3]`;
    expect(mod?.slowField(undefined, text)).toEqual([]);
    expect(mod?.withSlowFindings(body, undefined, text)).toBe(body);
  });
});

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

async function spec(
  body: string,
  structured: unknown,
  message = "VERDICT: PASS\nfine",
  claude = false,
  environment?: { name: string; installed: true },
) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const dir = checkoutDir();
  mkdirSync(join(dir, ".devd"));
  writeFileSync(
    join(dir, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "junit.xml",
      ...(environment === undefined ? {} : { pmv_environment: environment }),
    }),
  );
  const file = join(dir, "spec.md");
  writeFileSync(file, body);
  const reviewer = new FakeReviewer(() => ok({ message, usage: USAGE, structured }));
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  let out = "";
  let error = "";
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: (text) => {
      error += text;
    },
    which: () => null,
    tracker: factory,
    reviewer: claude
      ? claudeReviewerWith(async () =>
          ok({
            pid: 1,
            exitCode: 0,
            signal: null,
            timedOut: false,
            stderr: "",
            truncated: false,
            durationMs: 0,
            stdout: JSON.stringify({
              type: "result",
              result: message,
              usage: { input_tokens: 1, output_tokens: 1 },
              structured_output: structured,
            }),
          }),
        )
      : reviewer.factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("these tests never start a session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("these tests never ship");
    },
    // The Claude reviewer reads a fresh checkout; the fake git makes one.
    specGitExec: fakeSpecGit({ [dir]: {} }).exec,
    readStdin: async () => "",
  };
  const code = await main(["review", "spec", "--card", "A-1", file], deps);
  const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
  if (!store.ok) throw new Error("store failed to open");
  const rows = store.value.specReviewsForCard("A-1");
  store.value.close();
  return { code, out, error, rows, schemas: (reviewer.optionsGiven ?? []).map((o) => o?.schema) };
}

describe("devd review spec with the field", () => {
  test("uses structured review text when Claude result is JSON only", async () => {
    const r = await spec(
      card("[unit] a"),
      {
        verdict: "FAIL",
        review_text: "VERDICT: FAIL\n- [high] Contradiction: fix the criterion.",
        untagged_slow_criteria: [],
        real_run_criteria: [1],
        long_wait_criteria: [],
      },
      '{"untagged_slow_criteria":[]}',
      true,
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain("- [high] Contradiction: fix the criterion.");
  });

  test("Claude JSON-only results store and print structured PASS and FAIL", async () => {
    for (const review_text of [
      "VERDICT: PASS\nNo findings.",
      "VERDICT: FAIL\n- [high] Contradiction: fix it.",
    ]) {
      const r = await spec(
        card("[unit] a"),
        {
          verdict: review_text.startsWith("VERDICT: PASS") ? "PASS" : "FAIL",
          review_text,
          untagged_slow_criteria: [],
          real_run_criteria: [1],
          long_wait_criteria: [],
        },
        "{}",
        true,
      );
      expect(r.code).toBe(review_text.startsWith("VERDICT: PASS") ? 0 : 1);
      expect(r.out).toBe(review_text);
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0]?.verdict).toBe(review_text.startsWith("VERDICT: PASS") ? "PASS" : "FAIL");
      expect(r.rows[0]?.reply).toBe(review_text);
    }
  });

  test("missing or malformed structured fields cannot accept a PASS result", async () => {
    for (const structured of [
      undefined,
      {},
      { untagged_slow_criteria: [] },
      {
        verdict: "PASS",
        review_text: "VERDICT: PASS",
        untagged_slow_criteria: ["1"],
        real_run_criteria: [1],
        long_wait_criteria: [],
      },
      {
        verdict: "PASS",
        review_text: 1,
        untagged_slow_criteria: [],
        real_run_criteria: [1],
        long_wait_criteria: [],
      },
    ]) {
      const r = await spec(card("[unit] a"), structured, "VERDICT: PASS", true);
      expect(r.code).toBe(1);
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0]?.verdict).toBe("NONE");
    }
  });

  test("timing-only response is stored and reported as a failure", async () => {
    const timingOnly = { untagged_slow_criteria: [] };
    const r = await spec(card("[unit] a"), timingOnly, JSON.stringify(timingOnly), true);
    expect(r.code).toBe(1);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]?.verdict).toBe("NONE");
    expect(r.error).toContain("no VERDICT: PASS or VERDICT: FAIL line");
  });

  test("contradictory verdict lines do not produce a pass", async () => {
    for (const review_text of [
      "",
      "VERDICT: PASS\nVERDICT: FAIL",
      "VERDICT: FAIL\nVERDICT: PASS",
    ]) {
      const r = await spec(
        card("[unit] a"),
        {
          verdict: "PASS",
          review_text,
          untagged_slow_criteria: [],
          real_run_criteria: [1],
          long_wait_criteria: [],
        },
        "{}",
        true,
      );
      const conflict = review_text.includes("VERDICT: FAIL");
      expect(r.code).toBe(conflict ? 1 : 0);
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0]?.verdict).toBe(conflict ? "NONE" : "PASS");
      expect(r.out).toBe(review_text);
    }
  });

  const stub = {
    verdict: "PASS",
    review_text: "VERDICT: PASS\nfine",
    untagged_slow_criteria: [3, 99],
    real_run_criteria: [1],
    long_wait_criteria: [],
  };
  const base = ["[unit] a", "[unit] b"];

  test("a [unit] criterion 3 without the pre-merge tag fails and is named", async () => {
    for (const three of ["[unit] c"]) {
      const r = await spec(card(...base, three), stub);
      expect(r.code).toBe(1);
      expect(r.out).toContain("VERDICT: FAIL");
      expect(r.out).toContain("criterion 3 is slow");
      expect(r.out).not.toContain("criterion 99");
    }
  });

  test("the review call is given the reply schema", async () => {
    const mod = await load();
    const r = await spec(card(...base, "[unit] c"), stub);
    expect(mod?.SPEC_REPLY_SCHEMA).toBeDefined();
    expect(r.schemas[0]).toEqual(mod?.SPEC_REPLY_SCHEMA);
  });

  test("a criterion 3 with no tag at all runs as pre-merge: the slow list adds no finding", async () => {
    const r = await spec(card(...base, "c"), stub);
    expect(r.code).toBe(0);
    expect(r.out).toContain("VERDICT: PASS");
    expect(r.out).not.toContain("is slow");
  });

  test("a [pre-merge] criterion 3 is dropped and the review passes", async () => {
    const r = await spec(card(...base, "[pre-merge] c", "[unit] d covers: 3"), stub);
    expect(r.code).toBe(0);
    expect(r.out).toContain("VERDICT: PASS");
    expect(r.out).not.toContain("is slow");
  });
});

describe("declared observation phases", () => {
  const environment: { name: string; installed: true } = {
    name: "installed fixture",
    installed: true,
  };
  const reply = {
    verdict: "PASS",
    review_text: "VERDICT: PASS\nfine",
    untagged_slow_criteria: [3],
    real_run_criteria: [1],
    long_wait_criteria: [],
  };
  const first = ["[unit] first", "[unit] second"];
  const future =
    "[post-deploy] After release and installation, manually run `devd --version` and record the installed release version in proof.txt. host: local actor: verifier output: ~/proof.txt";

  test("declared later phases are not forced back to pre-merge", async () => {
    for (const criterion of [
      future,
      String.raw`\[e2e\] After deployment, manually run devd --version and record the installed release version in proof.txt. host: local actor: verifier output: ~/proof.txt`,
      "[post-merge] Read the landed source with `cat README.md`.",
    ]) {
      const r = await spec(
        card(...first, criterion),
        reply,
        "VERDICT: PASS\nfine",
        false,
        environment,
      );
      expect(r.code).toBe(0);
      expect(r.out).toStartWith("VERDICT: PASS");
      expect(r.out).not.toContain("criterion 3 is slow");
    }
  });

  test("manual observation without a command needs no new rule", async () => {
    const r = await spec(
      card(
        "[unit] Manually inspect the supplied text VERDICT: PASS and record that its verdict is PASS.",
      ),
      {
        verdict: "PASS",
        review_text: "VERDICT: PASS\nfine",
        untagged_slow_criteria: [],
        real_run_criteria: [1],
        long_wait_criteria: [],
      },
    );
    expect(r.code).toBe(0);
  });

  test("the future observation still requires its environment", async () => {
    const r = await spec(card(...first, future), reply);
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "criterion 3 is tagged [post-deploy] but the repo config has no pmv_environment",
    );
  });

  test("an installed proof explicitly assigned pre-merge still conflicts", async () => {
    const r = await spec(
      card(
        "[unit] first covers: 3, `bun test`",
        "[unit] second",
        "[pre-merge] Observe the public entry point.\n   tools: installed-release",
      ),
      reply,
      "VERDICT: PASS\nfine",
      false,
      environment,
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain("criterion 3 is tagged [pre-merge] but needs installed");
  });

  test("spec keeps its finding", async () => {
    const review_text = "VERDICT: FAIL\n- [high] The required deployed result was not observed.";
    const r = await spec(
      card(...first, future),
      {
        verdict: "FAIL",
        review_text,
        untagged_slow_criteria: [3],
        real_run_criteria: [1],
        long_wait_criteria: [],
      },
      review_text,
      false,
      environment,
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain("required deployed result was not observed");
  });
});
