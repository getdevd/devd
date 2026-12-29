import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../helpers/paths.ts";

const read = (name: string) => readFileSync(join(REPO_ROOT, "roles", name), "utf8");
const lines = (name: string) => read(name).split("\n");
const trigger = "fewer Engineers than spawn accepts";
const refTrigger = "fewer Engineers run than `devd spawn` accepts";

describe("the TL grooms the Backlog", () => {
  const ref = lines("tl-reference.md");
  const grooming = ref.find((line) => line.includes("groom the first Backlog card")) ?? "";
  const drafting = ref.find((line) => line.includes("look for work that is not yet a card")) ?? "";
  const specCap = ref.find((line) => line.startsWith("- A spec-cap notice")) ?? "";
  const filing = ref.find((line) => line.includes("Move it ready only after")) ?? "";

  test("tl.md and tl-reference.md use one trigger, whether or not the ready list is empty", () => {
    const pointer = lines("tl.md").find((line) => line.includes(trigger));
    expect(pointer).toBeDefined();
    expect(pointer).not.toContain("ready list is empty");
    expect(grooming).toContain(refTrigger);
    expect(grooming).toContain("whether or not `devd card list --ready` is empty");
  });

  test("drafting new cards keeps the empty ready list trigger", () => {
    expect(drafting).toContain("`devd card list --ready` is empty");
  });

  for (const phrase of [
    "run `devd review spec <file> --card <id>`",
    "On FAIL with findings, change the text to fix them",
    "review the same file again",
    "at most 4 reviews",
    "follow the spec-cap rule",
    "On a reviewer error or a timeout",
    "leave the card in the backlog",
  ]) {
    test(`the grooming bullet says: ${phrase}`, () => {
      expect(grooming).toContain(phrase);
    });
  }

  test("a card moves to ready only under the cmp guard", () => {
    expect(grooming).toContain("move it ready as the filing rules say");
    expect(specCap).toContain("move it ready by the filing rules");
    expect(filing).toContain("`cmp <file>");
    expect(filing).toContain("equals the file that passed");
  });
});

test("the main edit rule exports the description, consistently with the reference", () => {
  const rule = lines("tl-reference.md").find((line) => line.includes("Take the input of"));
  expect(rule).toContain("--body --json --project <p>");
  expect(rule).toContain("jq -j .description");
  expect(rule).toContain("from the `description` field");
  expect(rule).not.toContain("save `devd card show");
  expect(read("tl.md")).toContain("a spec review or card edit");
});
