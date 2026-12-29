import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const read = (f: string) => readFileSync(join(REPO_ROOT, f), "utf8");

describe("role texts name the cause options", () => {
  test("each line that runs `devd owner-need add` names --kind and --resource", () => {
    for (const role of ["em", "engineer", "tl"]) {
      const lines = read(`roles/${role}.md`)
        .replace(/\n {3}/g, " ")
        .split("\n")
        .filter((l) => l.includes("`devd owner-need add"));
      expect(lines.length).toBeGreaterThan(0);
      for (const l of lines) {
        expect(l).toContain("--kind <kind>");
        expect(l).toContain("--resource <name>");
        expect(l).toContain(
          "credential, human-action, test-environment, deploy, spend or decision",
        );
      }
    }
  });

  test("every role line that names CANNOT_JUDGE names its cause", () => {
    let seen = 0;
    for (const f of readdirSync(join(REPO_ROOT, "roles")).filter((n) => n.endsWith(".md")))
      for (const l of read(`roles/${f}`)
        .split("\n")
        .filter((x) => /CANNOT_JUDGE/i.test(x))) {
        seen++;
        expect(l).toMatch(/"?cause"?[^\n]*kind[^\n]*resource/);
      }
    expect(seen).toBeGreaterThanOrEqual(3);
  });

  test("the verifier line for CANNOT_JUDGE names the cause with its kinds and resource", () => {
    const text = read("roles/verifier.md").replace(/\s+/g, " ");
    const at = text.indexOf("Give `CANNOT_JUDGE` when");
    const line = text.slice(at, text.indexOf(" Why:", at));
    expect(line).toContain('"cause": {"kind": "<kind>", "resource": "<name>"}');
    expect(line).toContain("credential, human-action, test-environment, deploy, spend or decision");
    expect(line).toContain("devd gap resource add");
  });

  test("every role line that names CANNOT_JUDGE with a report says where the cause goes", () => {
    const files = readdirSync(join(REPO_ROOT, "roles")).filter((f) => f.endsWith(".md"));
    const lines = files.flatMap((f) =>
      read(`roles/${f}`)
        .replace(/\n {2,3}(?=\S)/g, " ")
        .split("\n")
        .filter((l) => l.includes("`CANNOT_JUDGE` report arrives as"))
        .map((l) => ({ f, l })),
    );
    expect(lines.map((x) => x.f)).toEqual(["tl-reference.md"]);
    for (const { l } of lines) {
      expect(l).toContain("`cause`");
      expect(l).toContain("`kind`");
      expect(l).toContain("`resource`");
      expect(l).toContain("credential, human-action, test-environment, deploy, spend or decision");
    }
  });

  test("every text in src and roles that shows `owner-need add` holds both options", () => {
    const files = [
      ...readdirSync(join(REPO_ROOT, "roles")).map((f) => `roles/${f}`),
      ...readdirSync(join(REPO_ROOT, "src"), { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith(".ts"))
        .map((f) => `src/${f}`),
    ];
    let seen = 0;
    for (const f of files) {
      for (const l of read(f)
        .replace(/\n {2,3}(?=\S)/g, " ")
        .split("\n")) {
        if (
          !/owner-need add (<|\$|")/.test(l) ||
          l.trimStart().startsWith("//") ||
          l.trimStart().startsWith("/*") ||
          l.trimStart().startsWith("*")
        )
          continue;
        seen++;
        expect(l).toContain("--kind <kind>");
        expect(l).toContain("--resource <name>");
      }
    }
    expect(seen).toBeGreaterThanOrEqual(6);
  });

  test("the EM text tells to approve or decline with the owner prompt id", () => {
    const line = read("roles/em.md")
      .split("\n")
      .find((l) => l.includes("devd gap approve"));
    expect(line).toBeDefined();
    expect(line).toContain("devd gap approve <id> --owner-prompt <n>");
    expect(line).toContain("devd gap decline <id> --reason <text> --owner-prompt <n>");
  });
});
