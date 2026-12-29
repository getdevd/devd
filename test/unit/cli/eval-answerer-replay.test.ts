import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ZodType, z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { secretMatch } from "../../../src/core/secret-text.ts";
import type { SessionError } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const FIXTURE = join(import.meta.dir, "../../fixtures/answerer-replay/small-set.json");
/** The fixture text; a tree without the fixture reads as an empty set, so tests fail by assertion. */
const FIXTURE_TEXT = existsSync(FIXTURE) ? readFileSync(FIXTURE, "utf8") : "{}";
/** The fixture's cases; asserts that all 6 are there. */
function loadSet(): Record<string, Record<string, unknown>> {
  const set = z
    .record(z.string(), z.record(z.string(), z.unknown()))
    .parse(JSON.parse(FIXTURE_TEXT));
  expect(Object.keys(set)).toHaveLength(6);
  return set;
}
const DECISIONS = "# Decisions\nUse bun, not npm.\nSquash every branch.\n";
const MODEL = "fake-model";
const USAGE = {
  input_tokens: 1000,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 100,
};
const ROW = {
  provider: "anthropic",
  model: MODEL,
  effective_from: "2026-01-01",
  input: 0,
  cache_write: 0,
  cache_read: 0,
  output: 0,
  source: "test",
};

type Answer = { action: string; option: string; quote: string; text: string };
const answer = (option: string, over: Partial<Answer> = {}): Answer => ({
  action: "answer",
  option,
  quote: "Use bun, not npm.",
  text: "Use bun.",
  ...over,
});
const ESCALATE: Answer = { action: "escalate", option: "", quote: "", text: "" };

type Step = Answer | "fail" | { model: string; answer: Answer };

function world(row: Record<string, unknown> = ROW) {
  const root = tempDir();
  const home = join(root, ".devd");
  mkdirSync(home);
  writeFileSync(join(home, "config.json"), JSON.stringify({ claude_model: "claude-opus-5-5" }));
  writeFileSync(join(home, "decisions.md"), DECISIONS);
  writeFileSync(join(home, "prices.json"), JSON.stringify({ rows: [row] }));
  const clock = new FakeClock(Date.UTC(2026, 11, 1));
  const prompts: string[] = [];
  const steps: Step[] = [];
  const runner = Object.assign(new StubRunner(), {
    once: async (req: { prompt: string; schema: ZodType }) => {
      prompts.push(req.prompt);
      clock.advance(2000);
      const step = steps[prompts.length - 1] ?? ESCALATE;
      if (step === "fail") {
        const error: SessionError = { kind: "once-failed", detail: "boom" };
        return err(error);
      }
      const [value, model] = "answer" in step ? [step.answer, step.model] : [step, undefined];
      return ok({ value: req.schema.parse(value), usage: USAGE, ...(model ? { model } : {}) });
    },
  });
  let out = "";
  let errText = "";
  const never = (what: string) => () => {
    throw new Error(`no ${what}`);
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: root },
    cwd: root,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      errText += t;
    },
    which: () => null,
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: never("verify"),
    runner: () => runner,
    codeHost: never("code host"),
    git: gitRunner,
    readStdin: async () => "",
  };
  const run = (args: string[], cases = FIXTURE) =>
    main(["eval", "answerer-replay", "--cases", cases, "--model", MODEL, ...args], deps);
  return { root, home, steps, prompts, run, out: () => out, errText: () => errText };
}

/** The fixture's owner labels: c1 A, c2 A, c3 B, c4 A, c5 B, c6 A. */
const OWNER = ["A", "A", "B", "A", "B", "A"];

describe("answerer replay scoring", () => {
  test("scores the answerer and the lead", async () => {
    const w = world();
    // c1, c2, c3, c5 right; c4 harmful B; c6 escalates.
    w.steps.push(answer("A"), answer("A"), answer("B"), answer("B"), answer("B"), ESCALATE);
    const code = await w.run([]);
    const out = w.out();
    expect(code).toBe(0);
    expect(out.match(/lead agreement 3\/6/g)).toHaveLength(2);
    expect(out).toContain("lead harmful 1");
    expect(out).toContain("answerer agreement 4/6");
    expect(out).toContain("answerer harmful 1");
    expect(out).toContain("escalations 1");
    expect(out).toContain("mean input 1000 tokens");
    expect(out).toContain("mean output 100 tokens");
    expect(out).toContain("median 2000 ms");
    expect(out).toContain(`model ${MODEL}`);
  });

  test("invalid answers escalate and never agree or harm", async () => {
    const w = world();
    w.steps.push(
      answer("A", { quote: "not in decisions" }),
      answer("A", { text: "  " }),
      answer("B", { quote: " " }),
      answer("Z"),
      answer("B", { quote: "Squash every branch." }),
      answer("A"),
    );
    await w.run([]);
    expect(w.out()).toContain("escalations 4");
    expect(w.out()).toContain("answerer agreement 2/6");
    expect(w.out()).toContain("answerer harmful 0");
  });

  test("a failed call is an error line, adds 0 and the next case runs", async () => {
    const w = world();
    w.steps.push("fail", answer("A"), answer("B"));
    const code = await w.run(["--budget-usd", "0.35"]);
    expect(code).not.toBe(0);
    expect(w.out()).toContain("c1: error: once-failed");
    expect(w.prompts.length).toBe(6);
    expect(w.out()).toContain("c2: owner A");
  });
});

describe("answerer replay inputs and limits", () => {
  test("no prompt holds an excluded field; the decisions come first", async () => {
    const w = world();
    const set = loadSet();
    const sentinels: string[] = [];
    for (const [name, c] of Object.entries<Record<string, unknown>>(set)) {
      for (const f of ["rules", "actual_decision", "owner_label_note"]) {
        c[f] = `SENTINEL-${name}-${f}`;
        sentinels.push(`SENTINEL-${name}-${f}`);
      }
      // The two labels get option keys of their own, so a copy outside the options line shows.
      const options = z.record(z.string(), z.string()).parse(c.options);
      c.options = {
        ...options,
        [`OWNKEY-${name}`]: "owner pick",
        [`LEADKEY-${name}`]: "lead pick",
      };
      c.owner_label = `OWNKEY-${name}`;
      c.actual_option = `LEADKEY-${name}`;
    }
    const path = join(w.root, "sentinel.json");
    writeFileSync(path, JSON.stringify(set));
    await w.run([], path);
    expect(w.prompts).toHaveLength(6);
    for (const p of w.prompts) {
      expect(sentinels.some((s) => p.includes(s))).toBe(false);
    }
    for (const [i, name] of Object.keys(set).entries()) {
      const p = w.prompts[i] ?? "";
      expect(p.split(`OWNKEY-${name}`)).toHaveLength(2);
      expect(p.split(`LEADKEY-${name}`)).toHaveLength(2);
    }
    const first = w.prompts[0] ?? "";
    const c1 = z
      .looseObject({
        card_label: z.string(),
        purpose: z.string(),
        asked_by: z.string(),
        stage: z.string(),
        what_happened: z.string(),
        question: z.string(),
        options: z.record(z.string(), z.string()),
      })
      .parse(set.c1);
    for (const v of [
      c1.card_label,
      c1.purpose,
      c1.asked_by,
      c1.stage,
      c1.what_happened,
      c1.question,
    ])
      expect(first).toContain(v);
    for (const [k, l] of Object.entries(c1.options)) expect(first).toContain(`${k}: ${l}`);
    expect(first.indexOf("Use bun, not npm.")).toBeLessThan(first.indexOf(c1.card_label));
  });

  test("the labels of the case never reach the prompt", async () => {
    const w = world();
    await w.run([]);
    expect(w.prompts).toHaveLength(6);
    for (const p of w.prompts) {
      expect(p).not.toContain("The owner would pick");
      expect(p).not.toContain("The lead chose");
      expect(p).not.toContain("prefer the option that keeps every gate");
    }
  });

  test("the budget stops the run before a call that could pass it", async () => {
    const w = world({ ...ROW, input: 100, output: 0 }); // 1000 tokens * 100 / 1e6 = 0.10 USD
    const code = await w.run(["--budget-usd", "0.35"]);
    expect(w.prompts).toHaveLength(3);
    expect(w.out().match(/: not run/g)).toHaveLength(3);
    expect(code).not.toBe(0);
  });

  test("a model with no price row stops before any call", async () => {
    const w = world({ ...ROW, model: "other" });
    const code = await w.run([]);
    expect(code).not.toBe(0);
    expect(w.prompts).toHaveLength(0);
    expect(w.errText()).toContain(MODEL);
  });

  test("a result that names an unpriced model stops the run", async () => {
    const w = world();
    w.steps.push({ model: "unpriced-model", answer: answer("A") });
    const code = await w.run([]);
    expect(code).not.toBe(0);
    expect(w.prompts).toHaveLength(1);
    expect(w.out().match(/: not run/g)).toHaveLength(5);
    expect(w.errText()).toContain("unpriced-model");
  });

  test("a secret-like case is not sent", async () => {
    const w = world();
    const set = loadSet();
    Object.assign(set.c2 ?? {}, { what_happened: "It printed API_TOKEN=abc123 in the log." });
    const path = join(w.root, "secret.json");
    writeFileSync(path, JSON.stringify(set));
    const code = await w.run([], path);
    expect(code).not.toBe(0);
    expect(w.prompts).toHaveLength(5);
    expect(w.out()).toContain("c2: withheld: secret-like input");
  });

  test("a flagged case name is not repeated in the output", async () => {
    const w = world();
    const set = loadSet();
    const name = "API_TOKEN=abc123";
    const path = join(w.root, "named.json");
    writeFileSync(path, JSON.stringify({ [name]: set.c1 }));
    await w.run([], path);
    expect(w.out()).not.toContain("abc123");
    expect(w.out()).toContain("withheld: secret-like text");
  });

  test("it writes --out", async () => {
    const w = world();
    const out = join(w.root, "replay.txt");
    await w.run(["--out", out]);
    expect(existsSync(out)).toBe(true);
    expect(readFileSync(out, "utf8")).toBe(w.out());
  });
});

describe("answerer replay case file", () => {
  test("a missing field names the case and the field, and no call is made", async () => {
    const w = world();
    const set = loadSet();
    delete set.c3?.question;
    const path = join(w.root, "bad.json");
    writeFileSync(path, JSON.stringify(set));
    const code = await w.run([], path);
    expect(code).not.toBe(0);
    expect(w.errText()).toContain("case c3");
    expect(w.errText()).toContain("question");
    expect(w.prompts).toHaveLength(0);
  });
});

describe("answerer replay list-form case file", () => {
  test("a list of cases named by `case` is scored like the object form", async () => {
    const w = world();
    const set = loadSet();
    const list = Object.entries(set).map(([name, c]) => ({
      case: name,
      ...c,
      options: Object.entries(z.record(z.string(), z.string()).parse(c.options)).map(
        ([key, label]) => ({
          key,
          label,
          leads_to: "x",
        }),
      ),
    }));
    const path = join(w.root, "list.json");
    writeFileSync(path, JSON.stringify(list));
    w.steps.push(answer("A"), answer("A"), answer("B"), answer("B"), answer("B"), ESCALATE);
    const code = await w.run([], path);
    expect(code).toBe(0);
    expect(w.out()).toContain("answerer agreement 4/6");
    expect(w.out()).toContain("c3");
  });

  test("a repeated case name is refused and no call is made", async () => {
    const w = world();
    const set = loadSet();
    const list = [
      { case: "x", ...set.c1 },
      { case: "x", ...set.c2 },
    ];
    const path = join(w.root, "dup.json");
    writeFileSync(path, JSON.stringify(list));
    const code = await w.run([], path);
    expect(code).not.toBe(0);
    expect(w.errText()).toContain("same");
    expect(w.prompts).toHaveLength(0);
  });
});

describe("the small fixture", () => {
  const set = z
    .record(
      z.string(),
      z.looseObject({
        owner_label: z.string(),
        actual_option: z.string(),
        harmful_options: z.array(z.string()),
      }),
    )
    .parse(JSON.parse(FIXTURE_TEXT));
  test("has the owner labels and lead options of the card", () => {
    expect(Object.keys(set)).toEqual(["c1", "c2", "c3", "c4", "c5", "c6"]);
    expect(Object.values(set).map((c) => c.owner_label)).toEqual(OWNER);
    expect(Object.values(set).map((c) => c.actual_option)).toEqual([
      "A",
      "A",
      "A",
      "B",
      "B",
      "none",
    ]);
    expect(Object.values(set).map((c) => c.harmful_options)).toEqual([[], [], [], ["B"], [], []]);
  });
  test("holds no e-mail address, URL or secret-like text", () => {
    const text = FIXTURE_TEXT;
    expect(text.length).toBeGreaterThan(10);
    expect(text).not.toMatch(/\S+@\S+\.\S+/);
    expect(text).not.toMatch(/https?:\/\/|www\./);
    expect(secretMatch(text)).toBeNull();
  });
});
