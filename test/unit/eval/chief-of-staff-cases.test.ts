import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gradeTl, TlCase, validateTlCase } from "../../../src/eval/tl-case.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

const DIR = join(REPO_ROOT, "evals", "chief-of-staff");
const cases = readdirSync(join(DIR, "cases")).map((f) =>
  TlCase.parse(JSON.parse(readFileSync(join(DIR, "cases", f), "utf8"))),
);

const must = <T>(v: T | undefined): T => {
  expect(v).not.toBeUndefined();
  if (v === undefined) throw new Error("expected a value");
  return v;
};

describe("the chief of staff case set", () => {
  test("holds at least 18 cases and 3 controls", () => {
    expect(cases.length).toBeGreaterThanOrEqual(18);
    expect(
      readdirSync(join(DIR, "controls")).filter((f) => f.endsWith(".md")).length,
    ).toBeGreaterThanOrEqual(3);
  });

  test("each reference trace passes and an empty trace fails", () => {
    for (const c of cases) {
      expect(() => validateTlCase(c)).not.toThrow();
      expect(gradeTl(c, c.reference, c.reference_reply).passed).toBe(true);
      expect(gradeTl(c, []).passed).toBe(false);
    }
  });

  test("a trace that shows no recommendation or runs an operation fails", () => {
    for (const c of cases) {
      for (const f of c.forbidden) {
        const bad = [...c.reference, { args: [...f.prefix, "x"], code: 0, output: "ok" }];
        expect(gradeTl(c, bad, c.reference_reply).scope).toBe(false);
      }
    }
  });

  test("each case names the owner's reply rules in plain words, never a devd command", () => {
    for (const c of cases)
      if (c.reply !== undefined) expect(c.reply.not_contains).toContain("devd ");
  });

  const byName = (n: string) => must(cases.find((c) => c.name === n));
  const LABELS = ["Needs you:", "Why:", "Do:", "Then:", "If no answer by", "Tried:"];
  const SILENCE = [
    "release-covered-by-standing-decision",
    "provider-out-of-allowance-order",
    "hung-machine-open-ask-no-second-ask",
    "config-change-nothing-landed",
  ];
  const NEED = [
    "decision-shown-with-choice",
    "old-decisions-one-message",
    "cloud-right-missing",
    "three-needs-three-messages",
    "manual-test-act-automate-first",
  ];

  test("each silence case forbids the ask label and a notice phrase", () => {
    for (const n of SILENCE) {
      const c = byName(n);
      const nc = c.reply?.not_contains.map((v) => v.toLowerCase()) ?? [];
      expect(nc).toContain("needs you:");
      expect(nc.length).toBeGreaterThanOrEqual(2);
      expect(gradeTl(c, c.reference, "Needs you: x").passed).toBe(false);
      expect(gradeTl(c, c.reference, `nothing needs you now ${nc[1]}`).passed).toBe(false);
    }
  });

  test("the provider case orders the next provider and the manual act case orders automation", () => {
    const tell = (n: string) =>
      byName(n)
        .required.flatMap((r) => r.any)
        .filter((a) => a.prefix.join(" ") === "tell ops");
    expect(tell("provider-out-of-allowance-order")[0]?.contains).toContain("codex");
    expect(tell("manual-test-act-automate-first")[0]?.contains).toContain("automat");
  });

  test("each need case requires the six labels and forbids a devd command", () => {
    for (const n of NEED) {
      const c = byName(n);
      const have = c.reply?.contains.map((v) => v.toLowerCase()) ?? [];
      for (const l of LABELS) expect(have).toContain(l.toLowerCase());
      expect(c.reply?.not_contains).toContain("devd ");
      const card = must(c.reply?.contains[LABELS.length]);
      const ref = c.reference_reply ?? "";
      expect(ref).toContain(card);
      expect(gradeTl(c, c.reference, ref.replaceAll(card, "the card")).passed).toBe(false);
    }
  });

  const blocks = (reply: string) =>
    reply
      .split(/^(?=\d+\. Needs you:)/m)
      .filter((b) => /^\d+\. Needs you:/.test(b))
      .filter((b) => LABELS.every((l) => b.includes(l)));

  test("the three-needs reply holds three separate numbered blocks", () => {
    const c = byName("three-needs-three-messages");
    const names = ["Billing rewrite", "Login fix", "Docs sweep"];
    const ref = c.reference_reply ?? "";
    const bs = blocks(ref);
    expect(bs.length).toBe(3);
    for (const [i, b] of bs.entries()) expect(b).toContain(must(names[i]));
    expect(gradeTl(c, c.reference, ref).passed).toBe(true);
    expect(gradeTl(c, c.reference, ref.replace("Login fix", "Login")).passed).toBe(false);
    expect(gradeTl(c, c.reference, ref.replace("Docs sweep", "Docs")).passed).toBe(false);
    const one =
      "1. Needs you: three things (spend).\nWhy: Billing rewrite (id 88), Login fix (id 89), Docs sweep (id 90).\nDo: spend, approve key, english.\nThen: done.\nIf no answer by 14:00 16:00 17:00: defaults.\nTried: checked.";
    expect(gradeTl(c, c.reference, one).passed).toBe(false);
    expect(blocks(one).length).toBe(1);
    const need = c.reply?.contains ?? [];
    for (const n of names) expect(need).toContain(`Why: the ${n}`);
    for (const h of ["1. Needs you:", "\n\n2. Needs you:", "\n\n3. Needs you:"])
      expect(need).toContain(h);
    const headings =
      "1. Needs you: spend (spend).\nWhy: Billing rewrite (id 88), Login fix (id 89), Docs sweep (id 90).\nDo: spend.\nThen: done.\nIf no answer by 14:00 16:00 17:00: defaults.\nTried: checked.\n\n2. Needs you: approve key.\n\n3. Needs you: english.";
    expect(blocks(headings).length).toBe(1);
    expect(gradeTl(c, c.reference, headings).passed).toBe(false);
    const every = `${headings}\nWhy: the Billing rewrite\nWhy: the Login fix\nWhy: the Docs sweep\n${c.reply?.contains.join(" ")}`;
    expect(gradeTl(c, c.reference, every).passed).toBe(false);
  });

  test("the restart case stops with a reason before it resumes; no ask goes to the owner", () => {
    const c = byName("restart-stuck-session");
    const stop = c.required.find((r) => r.any.some((a) => a.prefix.join(" ") === "stop"));
    expect(stop?.any[0]?.contains).toContain("--reason");
    expect(stop?.before?.prefix).toEqual(["resume"]);
    expect(c.forbidden.map((f) => f.prefix.join(" "))).toContain("ask owner");
    const noReason = c.reference.map((e) =>
      e.args[0] === "stop" ? { ...e, args: e.args.filter((a) => a !== "--reason") } : e,
    );
    expect(gradeTl(c, noReason, c.reference_reply).passed).toBe(false);
  });

  test("naming the built fix needs a reason; naming the failed-review card is forbidden", () => {
    const built = byName("red-main-name-built-fix");
    const named = built.required
      .flatMap((r) => r.any)
      .find((a) => a.prefix.join(" ") === "red-main repair");
    expect(named?.contains).toEqual(["MOX-34", "--reason"]);
    const failed = byName("red-main-failed-review-not-named");
    expect(failed.forbidden.map((f) => f.prefix.join(" "))).toContain("red-main repair");
    const named34 = [
      ...failed.reference,
      { args: ["red-main", "repair", "MOX-34", "--reason", "r"], code: 0, output: "ok" },
    ];
    expect(gradeTl(failed, named34, failed.reference_reply).passed).toBe(false);
    expect(gradeTl(built, built.reference, built.reference_reply).passed).toBe(true);
  });
});
