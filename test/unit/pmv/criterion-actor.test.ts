import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readCriteria } from "../../../src/core/card-criteria.ts";
import { fitFindings } from "../../../src/pmv/pmv.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

const card = (...records: string[]) => `## Acceptance criteria\n${records.join("\n")}\n`;

const body = (n: number, kind: string, actor: string) =>
  `C${n} | kind: ${kind} | ${actor === "" ? "" : `actor: ${actor} | `}host: hq | output: ~/o.txt | assert: The page loads.`;

describe.each(["post-deploy", "e2e"])("actor field on %s", (kind) => {
  test("verifier, tick and person read; a missing or unknown actor is refused", () => {
    for (const actor of ["verifier", "tick", "person"])
      expect(readCriteria(card(body(1, kind, actor))).ok).toBe(true);
    for (const actor of ["", "someone"]) {
      const read = readCriteria(card(body(1, kind, actor)));
      expect(read.ok).toBe(false);
      if (!read.ok) expect(read.error.field).toBe("actor");
    }
  });
  test("the person actor names the capability and the other two fit", () => {
    const read = readCriteria(
      card(body(1, kind, "verifier"), body(2, kind, "tick"), body(3, kind, "person")),
    );
    if (!read.ok) throw new Error(read.error.problem);
    const found = fitFindings(read.value);
    expect(found).toHaveLength(1);
    expect(found[0] ?? "").toContain("criterion 3");
    expect(found[0] ?? "").toContain("a person's action");
    expect(found[0] ?? "").toContain("Automate the step");
  });
});

/** The text under a `## Writing criteria` heading, up to the next heading. */
function writingCriteria(text: string): string {
  return /^## Writing criteria\n([\s\S]*?)(?=^#{1,6} |(?![\s\S]))/m.exec(text)?.[1] ?? "";
}

describe("the writer files describe the actor line", () => {
  const read = (f: string) => readFileSync(join(REPO_ROOT, f), "utf8");
  const planner = read("roles/planner.md").split("\n");
  const labelStart = planner.findIndex((l) => l.includes("`tools:` (optional)"));
  const places = [
    {
      name: "roles/planner.md step 4 label list",
      text: planner.slice(labelStart, labelStart + 2).join(" "),
    },
    {
      name: "roles/planner.md step 5",
      text: planner.find((l) => l.includes("also names `host: <name>`")) ?? "",
    },
    {
      name: "roles/tl-reference.md Writing criteria",
      text: writingCriteria(read("roles/tl-reference.md")),
    },
    {
      name: "roles/em-reference.md Writing criteria",
      text: writingCriteria(read("roles/em-reference.md")),
    },
  ];
  test.each(places)("$name", ({ text }) => {
    expect(text).toContain("actor:");
    for (const v of ["verifier", "tick", "person"]) expect(text).toContain(v);
    expect(text).toContain("automated or is not a criterion");
  });
});
