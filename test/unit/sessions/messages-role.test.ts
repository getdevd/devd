/**
 * Every role prompt carries the three message rules the delivery code relies on: a
 * question goes out with `devd ask` and ends the turn; a message is acked first; an id
 * already seen is ignored.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const dir = join(REPO_ROOT, "roles");
const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
// The Planner has no message address: it talks to the human in its chat, so it sends no messages.
// The verifier and the release worker are one call that nobody answers: they are no session role and send no messages.
// release.md and autonomy.md are parts of a prompt (appended by writeRolePrompt), not roles of
// their own (tl-reference.md is read on demand by the TL; engineer-reference.md by the Engineer): the message rules are checked in the role files they follow.
const roles = files.filter(
  (f) =>
    ![
      "verifier.md",
      "verifier-rehearse.md",
      "release.md",
      "release-auto.md",
      "release-merge.md",
      "release-worker.md",
      "autonomy.md",
      "environment-recovery.md",
      "tl-scan.md",
      "tl-reference.md",
      "em-reference.md",
      "engineer-reference.md",
      "planner.md",
      "retro.md",
    ].includes(f),
);

describe("roles/*.md message rules", () => {
  test("there are role prompts to check", () => {
    expect(files.sort()).toEqual([
      "autonomy.md",
      "chief-of-staff-alone.md",
      "chief-of-staff.md",
      "em-reference.md",
      "em.md",
      "engineer-reference.md",
      "engineer.md",
      "environment-recovery.md",
      "operator-first.md",
      "planner.md",
      "release-auto.md",
      "release-merge.md",
      "release-worker.md",
      "release.md",
      "retro.md",
      "tester.md",
      "tl-reference.md",
      "tl-scan.md",
      "tl.md",
      "verifier-rehearse.md",
      "verifier.md",
    ]);
  });

  test("verifier.md asks only the EM, and only for missing access", () => {
    const flat = readFileSync(join(dir, "verifier.md"), "utf8").replace(/\s+/g, " ");
    expect(flat).toContain("devd ask em");
    expect(flat).not.toContain("devd ask tl");
    expect(flat).not.toContain("devd ask owner");
    expect(flat).toContain("not a FAIL and not a failed round");
    expect(flat).toContain("Never report while a criterion is unchecked");
  });

  test("verifier.md carries the report and staging-secret rules, and the checker rejects a copy without one", () => {
    const required = ["devd pmv report", "Never print a secret, write it to a file"];
    const problems = (text: string) => {
      const flat = text.replace(/\s+/g, " ");
      return required.filter((phrase) => !flat.includes(phrase));
    };
    const text = readFileSync(join(dir, "verifier.md"), "utf8");
    expect(problems(text)).toEqual([]);
    expect(problems(text.replaceAll("Never print a secret", "x"))).toEqual([
      "Never print a secret, write it to a file",
    ]);
  });

  for (const role of roles) {
    test(`${role}: ask permits independent supervision; ack first; ignore a seen id`, () => {
      const flat = readFileSync(join(dir, role), "utf8").replace(/\s+/g, " ");
      if (role === "tl.md") {
        expect(flat).toContain("only dependent work waits, so continue independent supervision");
        expect(flat).toContain("then `devd ack <id>` before you act on each message");
        expect(flat).toContain("Skip a message id you have seen");
        return;
      }
      if (role === "em.md") {
        expect(flat).toContain(
          "continue independent supervision while only the dependent work waits",
        );
        expect(flat).toContain("Ack a message first: run `devd ack <id>` before you act on it");
        expect(flat).toContain("skip a message id you have already seen");
        return;
      }
      if (role !== "engineer.md")
        expect(flat).toContain("Only dependent work waits; continue independent supervision.");
      expect(flat).toContain("Ack a message first: run `devd ack <id>` before you act on it");
      expect(flat).toContain("Ignore a message id you have already seen");
    });
  }
});
