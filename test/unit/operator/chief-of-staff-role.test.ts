import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import chief from "../../../roles/chief-of-staff.md" with { type: "text" };
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { tempDir } from "../../helpers/tmp.ts";

const must = <T>(v: T | undefined): T => {
  expect(v).not.toBeUndefined();
  if (v === undefined) throw new Error("expected a value");
  return v;
};

describe("roles/chief-of-staff.md", () => {
  test("is at most 6,000 characters and line 1 states the role", () => {
    expect(chief.length).toBeLessThanOrEqual(6000);
    expect(chief.split("\n")[0]).toMatch(/^You are the owner's chief of staff/);
  });

  test("has an examples section with 3 to 5 examples", () => {
    expect(chief).toContain("## Examples");
    const examples = chief.match(/<example>/g) ?? [];
    expect(examples.length).toBeGreaterThanOrEqual(3);
    expect(examples.length).toBeLessThanOrEqual(5);
    expect((chief.match(/<\/example>/g) ?? []).length).toBe(examples.length);
  });

  test("holds no word in capitals for emphasis and names devd tell ops", () => {
    // A command in backticks names its class in capitals; only prose is checked.
    expect(chief.replace(/`[^`]*`/g, "")).not.toMatch(/\b[A-Z]{2,}\b/);
    expect(chief).toContain("`devd tell ops`");
  });

  test("gives each rule a reason", () => {
    const rules = chief.split("\n").filter((l) => l.startsWith("- "));
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule).toContain("Why:");
  });

  const blocks = [...chief.matchAll(/```\n([\s\S]*?)```/g)].map((m) => must(m[1]));
  const inOrder = (text: string, labels: string[]) => {
    let at = -1;
    for (const l of labels) {
      const i = text.indexOf(l, at + 1);
      expect(i).toBeGreaterThan(at);
      at = i;
    }
  };
  const rule = (word: string) => {
    const r = chief.split("\n").find((l) => l.startsWith("- ") && l.includes(word));
    return must(r).toLowerCase();
  };

  test("holds the six-line need form, and sends the built digest unchanged", () => {
    const need = must(blocks.find((b) => b.startsWith("Needs you:")));
    inOrder(need, ["Needs you:", "Why:", "Do:", "Then:", "If no answer by", "Tried:"]);
    // The digest is built by `devd digest`; the role holds no digest template.
    expect(blocks.some((b) => b.startsWith("Digest"))).toBe(false);
    expect(chief).not.toContain("Landed: <name, then id>");
    const send = rule("devd digest");
    for (const w of ["digest:", "unchanged", "in your reply"]) expect(send).toContain(w);
  });

  test("the build-time example is a complete six-line message", () => {
    const ex = must(chief.split("<example>").find((e) => e.includes("build time")));
    inOrder(ex, ["Needs you:", "Why:", "Do:", "Then:", "If no answer by", "Tried:"]);
    for (const l of ["Needs you:", "Why:", "Do:", "Then:", "If no answer by", "Tried:"])
      expect(ex).toMatch(new RegExp(`^${l}`, "m"));
  });

  test("each rule of D2 to D6 and D8 states its condition and outcome", () => {
    const d2 = rule("own complete block");
    for (const w of ["number", "block"]) expect(d2).toContain(w);
    const d3 = rule("standing decisions");
    for (const w of ["access", "operator", "send no ask"]) expect(d3).toContain(w);
    const d4 = rule("Never write a devd command");
    expect(d4).toContain("do line");
    const d5 = rule("Ask once");
    for (const w of ["not ask again", "you line"]) expect(d5).toContain(w);
    const d6 = rule("asked before");
    for (const w of ["devd tell ops", "automated proof", "ask the owner only"])
      expect(d6).toContain(w);
    const d8 = rule("config notice");
    for (const w of ["config notice", "stall notice", "nothing landed", "under moved"])
      expect(d8).toContain(w);
  });

  test("the hard limit lets the chief of staff end a block that no step ended, and no manager command is named", () => {
    expect(chief).toContain(
      "- Leave routine work to devd and the operator; act yourself only when a step of devd failed to end a block, or the owner orders it. Why: the operator owns operations.",
    );
    for (const c of ["devd stop <session>", "devd resume <session>", "devd red-main repair <card>"])
      expect(chief).toContain(c);
    expect(chief).toContain(
      "Never start a session, change card text, merge past a failed gate or use an override.",
    );
    for (const c of ["devd decision", "devd owner close", "devd gap", "devd release"])
      expect(chief).not.toContain(c);
    expect(chief).toContain("On `audit loop`, run `devd inbox`.");
    expect(chief).not.toContain("incident line");
  });

  test("the em prompt holds the need form and the digest rule with operator.enabled true, none of it with false", () => {
    const dir = tempDir("chief-prompt-");
    const on = readFileSync(
      writeRolePrompt(join(dir, "on"), "em", "ask", "engineer", true),
      "utf8",
    );
    const off = readFileSync(
      writeRolePrompt(join(dir, "off"), "em", "ask", "engineer", false),
      "utf8",
    );
    expect(on).toContain("Needs you: <one plain sentence");
    expect(on).toContain("devd digest");
    expect(on).not.toContain("Landed: <name, then id>");
    expect(off).not.toContain(must(chief.split("\n")[0]));
    expect(off).not.toContain("devd digest");
    expect(off).not.toContain("If no answer by");
  });
});
