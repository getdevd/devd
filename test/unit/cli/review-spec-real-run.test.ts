import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import {
  hasNoRealRunSection,
  NO_REAL_RUN_FINDING,
  REAL_RUN_ASK,
  REAL_RUN_FIELD,
  realRunField,
  withRealRunFindings,
} from "../../../src/cli/review-spec-slow.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { criterionRecord } from "../../helpers/criteria.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const REPO_ROOT = join(import.meta.dir, "../../..");
const FINDING_TEXT = "no criterion runs the changed code for real before merge";
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

const card = (...criteria: string[]) =>
  `# card\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\n${criteria.map((c, i) => criterionRecord(i + 1, c)).join("\n")}\n`;

const THREE = card("[unit] a", "[local-stack] b", "[unit] c");

/** A reviewer reply that passes the card and lists these real-run criteria. */
const reply = (list: number[]) => ({
  verdict: "PASS",
  review_text: "VERDICT: PASS\nfine",
  untagged_slow_criteria: [],
  real_run_criteria: list,
  long_wait_criteria: [],
});

/** One home with its store: each `run` is one `devd review spec` call on the same card. */
function bench(projects: string[] = []) {
  const home = tempDir();
  const dir = checkoutDir();
  mkdirSync(join(home, ".devd"));
  mkdirSync(join(dir, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {},
      projects: Object.fromEntries(projects.map((p) => [p, { repo: dir }])),
    }),
  );
  writeFileSync(
    join(dir, ".devd", "config.json"),
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  const file = join(dir, "spec.md");
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  return async (body: string, structured: unknown, project?: string) => {
    writeFileSync(file, body);
    const reviewer = new FakeReviewer(() =>
      ok({ message: "VERDICT: PASS\nfine", usage: USAGE, structured }),
    );
    let out = "";
    let error = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home },
      cwd: dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        error += t;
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
    const code = await main(
      [
        "review",
        "spec",
        "--card",
        "A-1",
        file,
        ...(project === undefined ? [] : ["--project", project]),
      ],
      deps,
    );
    const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
    if (!store.ok) throw new Error("store failed to open");
    const rows = store.value.specReviewsForCard("A-1");
    store.value.close();
    return { code, out, error, rows, prompts: reviewer.prompts };
  };
}

const findingLines = (text: string) => text.split("\n").filter((l) => l.includes(FINDING_TEXT));

describe("devd review spec: the real-run check", () => {
  test("no listed criterion and no exception section: FAIL with one marked line, on both rounds", async () => {
    const run = bench();
    const first = await run(THREE, reply([]));
    expect(first.rows).toHaveLength(1);
    expect(first.rows[0]?.verdict).toBe("FAIL");
    const one = findingLines(first.rows[0]?.reply ?? "");
    expect(one).toHaveLength(1);
    expect(one[0]?.endsWith("(code check)")).toBe(true);

    const second = await run(`${THREE}\n## Notes\n\nA changed line.\n`, reply([]));
    expect(second.rows).toHaveLength(2);
    expect(second.rows[1]?.verdict).toBe("FAIL");
    const two = findingLines(second.rows[1]?.reply ?? "");
    expect(two).toHaveLength(1);
    expect(two[0]?.endsWith("(code check)")).toBe(true);
  });

  test("a listed [local-stack] criterion: no finding, stored PASS", async () => {
    const r = await bench()(THREE, reply([2]));
    expect(r.code).toBe(0);
    expect(r.rows[0]?.verdict).toBe("PASS");
    expect(r.rows[0]?.reply).not.toContain(FINDING_TEXT);
  });

  test("a listed number that is no criterion of the card does not count", async () => {
    const r = await bench()(THREE, reply([99]));
    expect(r.rows[0]?.verdict).toBe("FAIL");
    expect(findingLines(r.rows[0]?.reply ?? "")).toHaveLength(1);
  });

  test("a valid exception section: no finding, stored PASS", async () => {
    const body = `${THREE}\n## No real run\n\nThe card changes only role text files.\n`;
    const r = await bench()(body, reply([]));
    expect(r.rows[0]?.verdict).toBe("PASS");
    expect(r.rows[0]?.reply).not.toContain(FINDING_TEXT);
  });

  test("a reply without the field is invalid; the error names the field; no verdict is stored", async () => {
    const { real_run_criteria: _, ...rest } = reply([]);
    const r = await bench()(THREE, rest);
    expect(r.code).toBe(1);
    expect(r.out).toBe(`Invalid structured spec review: ${REAL_RUN_FIELD}`);
    expect(r.rows.filter((row) => row.verdict !== "NONE")).toEqual([]);
    expect(r.rows.map((row) => row.reply).join("\n")).not.toContain(FINDING_TEXT);
  });

  test("two project names give the same result", async () => {
    for (const list of [[], [2]]) {
      const results = [];
      for (const name of ["alpha", "omega"]) {
        const r = await bench(["alpha", "omega"])(THREE, reply(list), name);
        results.push({ code: r.code, verdict: r.rows[0]?.verdict, reply: r.rows[0]?.reply });
      }
      expect(JSON.stringify(results[0])).toBe(JSON.stringify(results[1]));
      expect(results[0]?.verdict).toBe(list.length === 0 ? "FAIL" : "PASS");
    }
  });

  test("the prompt holds the ask and names no repo, language or tool", async () => {
    const r = await bench()(THREE, reply([2]));
    expect(r.prompts[0]).toContain(REAL_RUN_ASK);
    for (const text of [REAL_RUN_FIELD, "real entry point", "observable result", "mocks or fakes"])
      expect(REAL_RUN_ASK).toContain(text);
    for (const text of ["## No real run", "actual constraint", "closest check that is feasible"])
      expect(r.prompts[0]).toContain(text);
    expect(REAL_RUN_ASK).not.toMatch(/\b200\b/);
    for (const word of ["acmeco", "bun", "devd-next"])
      expect(REAL_RUN_ASK.toLowerCase().split(/[^a-z0-9-]+/)).not.toContain(word);
  });
});

describe("withRealRunFindings", () => {
  const message = "VERDICT: PASS\nfine";
  const found = (body: string, list: number[]) =>
    withRealRunFindings(message, { real_run_criteria: list }, body);

  test("a criterion of a later phase does not count", () => {
    for (const tag of [
      "[post-deploy]",
      "[post-merge]",
      "[e2e]",
      "\\[post-deploy\\]",
      "\\[e2e\\]",
    ]) {
      const body = card("[unit] a", `${tag} b`);
      expect(realRunField({ real_run_criteria: [2], long_wait_criteria: [] }, body)).toEqual([]);
      expect(found(body, [2])).toBe(`VERDICT: FAIL\nfine\n${NO_REAL_RUN_FINDING}`);
    }
  });

  test("a criterion of a phase before the merge, or with no tag, counts", () => {
    for (const tag of ["[pre-merge] ", "[unit] ", "[local-stack] ", ""]) {
      const body = card("[unit] a", `${tag}b`);
      expect(realRunField({ real_run_criteria: [2], long_wait_criteria: [] }, body)).toEqual([2]);
      expect(found(body, [2])).toBe(message);
    }
  });

  test("the exception needs any text, not a length", () => {
    const withReason = (reason: string) =>
      `${THREE}\n## No real run\n${reason}\n\n## Notes\nmore\n`;
    for (const reason of ["docs only, no run", "x".repeat(400)]) {
      const out = found(withReason(reason), []);
      expect(out).toBe(message);
      expect(out).not.toContain(FINDING_TEXT);
    }
    for (const body of [withReason(" \t\n  "), `${THREE}\n## No real run\n`]) {
      const out = found(body, []);
      expect(out.startsWith("VERDICT: FAIL")).toBe(true);
      expect(out.split(FINDING_TEXT)).toHaveLength(2);
    }
  });

  test("the text in any other place is no exception", () => {
    const reason = "the card changes only text and nothing can run it";
    const others = [
      `${THREE}\nNote. No real run: ${reason}.\n`,
      `${THREE}\n> - [high] FAIL: ## No real run: ${reason}.\n`,
      `${THREE}\n\`\`\`\n## No real run\n${reason}\n\`\`\`\n`,
    ];
    for (const body of others) {
      expect(hasNoRealRunSection(body)).toBe(false);
      expect(findingLines(found(body, []))).toHaveLength(1);
    }
  });

  test("a fence closes only on its own character and length; the heading match is exact", () => {
    const reason = "the card changes only text and nothing can run it";
    const inside = [
      `${THREE}\n\`\`\`\n~~~\n## No real run\n${reason}\n\`\`\`\n`,
      `${THREE}\n\`\`\`\`\n\`\`\`\n## No real run\n${reason}\n\`\`\`\`\n`,
      `${THREE}\n\`\`\`\n\`\`\` text\n## No real run\n${reason}\n\`\`\`\n`,
      `${THREE}\n## No real run   \n${reason}\n`,
    ];
    for (const body of inside) expect(hasNoRealRunSection(body)).toBe(false);
    // An indented heading ends the reason: the text after it does not count.
    expect(hasNoRealRunSection(`${THREE}\n## No real run\n\n  ## Notes\n${reason}\n`)).toBe(false);
    expect(hasNoRealRunSection(`${THREE}\n\`\`\`\ncode\n\`\`\`\n## No real run\n${reason}\n`)).toBe(
      true,
    );
  });

  test("a copy of the finding that the reviewer carried is not kept twice, and goes when the check passes", () => {
    const carried = `VERDICT: FAIL\n- [open E1] ${FINDING_TEXT}. Add a criterion. (code check)`;
    expect(
      findingLines(
        withRealRunFindings(carried, { real_run_criteria: [], long_wait_criteria: [] }, THREE),
      ),
    ).toHaveLength(1);
    expect(
      withRealRunFindings(carried, { real_run_criteria: [2], long_wait_criteria: [] }, THREE),
    ).not.toContain(FINDING_TEXT);
  });

  test("a field that is not an array of integers leaves the reply as it is", () => {
    expect(realRunField({}, THREE)).toBeNull();
    expect(realRunField({ real_run_criteria: ["2"] }, THREE)).toBeNull();
    expect(withRealRunFindings(message, {}, THREE)).toBe(message);
  });
});

describe("role text", () => {
  const role = (name: string) => readFileSync(join(REPO_ROOT, "roles", name), "utf8");

  test("the parser accepts the section of both release card templates", () => {
    for (const name of ["release.md", "release-auto.md"]) {
      const template = role(name)
        .split("```")
        .filter((_, i) => i % 2 === 1)
        .find((block) => block.includes("## Acceptance criteria"));
      expect(template).toBeDefined();
      expect(hasNoRealRunSection(template ?? "")).toBe(true);
      expect(template).toContain(
        "## No real run\nThe card changes only three manifest version fields. The release script builds and runs the release after merge.\n",
      );
    }
  });

  test("the Engineer text names the section", () => {
    expect(role("engineer.md")).toContain("## No real run");
  });
});
