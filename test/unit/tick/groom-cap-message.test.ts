import { describe, expect, test } from "bun:test";
import { KIND_ROUTE } from "../../../src/core/message-routes.ts";
import { type GroomReview, sha256 } from "../../../src/tick/groom-state.ts";
import { groomRig } from "../../helpers/groom-rig.ts";
import { quiet } from "../../helpers/groom-units.ts";

const TEXT = "## What\n\nDo it.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Check it.\n";

/** A groom that ends with the exit `spec-cap` for `card`, whose review always finds `finding`. */
async function capMessage(card: string, finding: string): Promise<string> {
  let n = 0;
  const rig = await groomRig({
    noCard: ["p"],
    seams: {
      review: async (id): Promise<GroomReview> => ({
        kind: "FAIL",
        round: 1,
        findings: finding,
        sha: sha256(rig.fakes.get("p")?.descriptions.get(id) ?? ""),
      }),
      write: async (input) => ({
        ok: true,
        title: input.title,
        text: `${input.text}C${n + 2} | kind: unit | assert: Round ${++n}.\n`,
      }),
    },
  });
  rig.fakes.get("p")?.put(card, "Backlog", `card ${card}`, TEXT, {
    projectId: "P-p",
    milestone: "M1",
    milestoneOrder: 1,
    rank: 1,
  });
  await quiet(rig.ctx, () => rig.pass(), "p");
  const exits = rig.store.eventsOfKind("groom.exit");
  expect(exits.map((e) => e.data.exit)).toEqual(["spec-cap"]);
  const id = exits[0]?.data.message;
  const message = typeof id === "number" ? rig.store.getMessage(id) : null;
  if (message === null) throw new Error("no stored message");
  return message.text;
}

describe("the message of a groom that ends with spec-cap", () => {
  const cases: [string, string][] = [
    ["A-1", "the first card is vague about its file"],
    ["B-2", "the second card has no number"],
  ];
  for (const [card, finding] of cases) {
    test(`it names the card ${card} and its finding, and only steps that work`, async () => {
      const text = await capMessage(card, finding);
      expect(text).toContain(card);
      expect(text).toContain(finding);
      expect(text).toContain("Edit the card text");
      expect(text).toContain("ask the owner");
      expect(text).not.toContain("spec-decide");
    });
  }

  test("the action of groom-exit-tl does not name spec-decide", () => {
    const route = KIND_ROUTE["groom-exit-tl"];
    expect(route.action).not.toContain("spec-decide");
    expect(route.action).toContain("edit");
  });
});
