import { describe, expect, test } from "bun:test";
import { z } from "zod";
import * as capabilities from "../../../src/core/capability-names.ts";
import * as criteria from "../../../src/core/card-criteria.ts";
import * as seams from "../../../src/tick/groom-seams.ts";
import { correctionRefusal, editRefusal, sha256 } from "../../../src/tick/groom-state.ts";
import { groomRig } from "../../helpers/groom-rig.ts";
import { quiet } from "../../helpers/groom-units.ts";

/** A named list that a module exports; empty when it does not (so a base without it fails by assertion). */
const listOf = (module: object, name: string): string[] =>
  z
    .array(z.string())
    .catch([])
    .parse(Object.entries(module).find(([k]) => k === name)?.[1]);
const strOf = (module: object, name: string): string =>
  z
    .string()
    .catch("")
    .parse(Object.entries(module).find(([k]) => k === name)?.[1]);

const PLAIN =
  "## Goal\n\nSay hello.\n\n## Acceptance criteria\n\n1. The tool prints hello.\n2. The tool exits 0.\n";
const GOOD =
  "## Goal\n\nSay hello.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: The tool prints hello.\nC2 | kind: unit | assert: The tool exits 0.\n";
const BAD =
  "## Goal\n\nSay hello.\n\n## Acceptance criteria\n\nC1 | kind: command | actor: agent | assert: prints hello.\nC2 | kind: unit | tools: bun | assert: exits 0.\n";

describe("the writer prompt and the refusal of bad criterion lines", () => {
  test("the prompt holds every kind, actor and capability name of the parser lists", () => {
    const prompt = strOf(seams, "WRITER_PROMPT");
    const lists = [
      listOf(criteria, "CRITERION_KINDS"),
      listOf(criteria, "ACTORS"),
      listOf(capabilities, "BUILTIN_CAPABILITIES"),
      listOf(criteria, "NEED_NAMES"),
    ];
    expect(lists.every((l) => l.length > 0)).toBe(true);
    for (const v of lists.flat()) expect(prompt).toContain(v);
    expect(prompt).toContain("leave it out when no listed capability is needed");
  });

  test("the reason names both bad lines and all three wrong values", () => {
    const reason = editRefusal({ title: "t", text: PLAIN }, { title: "t", text: BAD }, "criteria");
    expect(reason).toContain("line 7");
    expect(reason).toContain("line 8");
    expect(reason).toContain('unknown kind "command"');
    expect(reason).toContain('unknown actor "agent"');
    expect(reason).toContain('"bun" is not a capability');
  });

  test("a plain numbered card is corrected, reviewed and put in Todo", async () => {
    const rig = await groomRig({
      tick: { ready_floor: 1 },
      noCard: ["p"],
      seams: {
        write: async (input) => ({ ok: true, title: input.title, text: GOOD }),
        review: async (card) => {
          const text = rig.fakes.get("p")?.descriptions.get(card) ?? "";
          return criteria.readCriteria(text).ok && text.includes("C1 |")
            ? { kind: "PASS", round: 1, findings: "VERDICT: PASS", sha: sha256(text) }
            : {
                kind: "FAIL",
                round: 1,
                findings: "the criteria are not criterion records",
                sha: sha256(text),
              };
        },
      },
    });
    rig.fakes.get("p")?.put("P-2", "Backlog", "card P-2", PLAIN, {
      projectId: "P-p",
      milestone: "M1",
      milestoneOrder: 1,
      rank: 1,
    });
    for (let i = 0; i < 4; i++) await quiet(rig.ctx, () => rig.pass(), "p");
    expect(rig.fakes.get("p")?.descriptions.get("P-2")).toBe(GOOD);
    expect(rig.fakes.get("p")?.cards.get("P-2")?.state.name).toBe("Todo");
  });
});

describe("a correction may add the missing Open decisions section", () => {
  const before = { title: "t", text: PLAIN };
  const noneText = `${GOOD}\n## Open decisions\n\nnone\n`;
  test("the line none is allowed where the card has no section", () => {
    expect(correctionRefusal(before, { title: "t", text: noneText })).toBeNull();
  });
  test("a real open decision that the card did not have is refused", () => {
    const text = `${GOOD}\n## Open decisions\n\nO1 | who: owner | topic: x | needed: y\n`;
    expect(correctionRefusal(before, { title: "t", text })?.reason).toContain("Open decisions");
  });
});

describe("the refusal names a duplicate field and a field out of order", () => {
  test("both are named beside a wrong value on another line", () => {
    const text =
      "## Goal\n\nSay hello.\n\n## Acceptance criteria\n\nC1 | kind: unit | kind: unit | assert: a.\nC2 | repo: r | kind: unit | assert: b\nC3 | kind: command | assert: c.\n";
    const reason = editRefusal({ title: "t", text: PLAIN }, { title: "t", text }, "criteria") ?? "";
    expect(reason).toContain('the field "kind" comes twice');
    expect(reason).toContain("line 7");
    expect(reason).toContain('the field "kind" is out of order');
    expect(reason).toContain("line 8");
    expect(reason).toContain('unknown kind "command"');
  });
});
