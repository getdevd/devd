import { expect, test } from "bun:test";
import * as state from "../../../src/tick/groom-state.ts";

// A build without the restore keeps the new text and only checks it, so these tests fail there by assertion.
const verdict = (findings: string, before: Text, written: Text) => {
  if (Object.hasOwn(state, "outputVerdict")) return state.outputVerdict(findings, before, written);
  const reason = state.editRefusal(before, written, findings);
  return { after: written, found: reason === null ? null : { reason, goal: false } };
};
type Text = { readonly title: string; readonly text: string };

const card = (c1: string, c2: string, c3: string, d2: string, goal = "Keep it working.") =>
  [
    "## Goal",
    goal,
    "",
    "## Decided",
    "D1 | scope: src/a.ts | topic: first | reason: one",
    `D2 | scope: src/b.ts | topic: second | reason: ${d2}`,
    "",
    "## Acceptance criteria",
    `C1 | kind: unit | assert: ${c1}`,
    `C2 | kind: unit | assert: ${c2}`,
    `C3 | kind: unit | assert: ${c3}`,
    "",
  ].join("\n");

const old = card("old one (new script)", "two (new script)", "three (new script)", "was");
const meta = { title: "T", text: old };
const run = (after: string, findings: string) => {
  const v = verdict(findings, meta, { title: "T", text: after });
  return { text: v.after.text, refusal: v.found?.reason ?? null };
};

test("a change of C1 and C2 keeps the new C1 and the old C2", () => {
  const after = card("new one (new script)", "two (new file)", "three (new script)", "was");
  const r = run(after, "C1 is vague");
  expect(r.text).toBe(
    card("new one (new script)", "two (new script)", "three (new script)", "was"),
  );
  expect(r.refusal).toBeNull();
});

test("a change of C1 and D2 keeps the old D2", () => {
  const after = card("new one (new script)", "two (new script)", "three (new script)", "now");
  const r = run(after, "C1 is vague");
  expect(r.text).toBe(
    card("new one (new script)", "two (new script)", "three (new script)", "was"),
  );
  expect(r.refusal).toBeNull();
});

test("a second finding that names C3 lets a change of C3 stay", () => {
  const after = card("new one (new script)", "two (new file)", "three (new file)", "was");
  const r = run(after, "C1 is vague\nC3 is vague");
  expect(r.text).toBe(card("new one (new script)", "two (new script)", "three (new file)", "was"));
  expect(r.refusal).toBeNull();
});

test("a change of the goal is still refused", () => {
  const after = card(
    "new one (new script)",
    "two (new script)",
    "three (new script)",
    "was",
    "Other.",
  );
  expect(run(after, "C1 is vague").refusal).toMatch(/^the goal changed/);
});

test("a removed criterion is still refused", () => {
  const after = old.replace(/C3 \|.*\n/, "");
  expect(run(after, "C1 is vague").refusal).toBe(
    "criterion 3 was removed or replaced and no finding names it",
  );
});

test("a change of only C2 gives back the stored text", () => {
  const after = card("old one (new script)", "two (new file)", "three (new script)", "was");
  const r = run(after, "C1 is vague");
  expect(r.text).toBe(old);
  expect(r.refusal).toBe("the text is unchanged");
});

// The groom itself: a writer output that changes only C2 is discarded, and nothing is saved.
const TEXT2 =
  "## What\n\nDo it.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Check it (new script).\nC2 | kind: unit | assert: Check two (new script).\n";

test("the groom discards a writer output that changes only C2 and saves nothing", async () => {
  const { groomRig } = await import("../../helpers/groom-rig.ts");
  const { quiet } = await import("../../helpers/groom-units.ts");
  const { LinearId } = await import("../../../src/core/ids.ts");
  const written: string[] = [];
  const rig = await groomRig({
    tick: { ready_floor: 1 },
    seams: {
      review: async (card) => ({
        kind: "FAIL",
        round: 1,
        findings: "C1 is vague",
        sha: state.sha256(rig.fakes.get("p")?.descriptions.get(card) ?? ""),
      }),
      write: async (input) => {
        written.push(input.text);
        return {
          ok: true,
          title: input.title,
          text: input.text.replace("Check two (new script)", "Check two (new file)"),
        };
      },
    },
  });
  const fake = rig.fakes.get("p");
  if (fake === undefined) throw new Error("no fake");
  await fake.updateCard(LinearId.parse("P-1"), { description: TEXT2 });
  for (let i = 0; i < 4; i++) await quiet(rig.ctx, () => rig.pass(), "p");
  expect(written.length).toBeGreaterThan(0);
  const writes = rig.store.eventsOfKind("groom.step").filter((e) => e.data.step === "write");
  expect(writes.length).toBeGreaterThan(0);
  expect(writes.map((e) => e.data.check)).toEqual(writes.map(() => "the text is unchanged"));
  expect(fake.descriptions.get("P-1")).toBe(TEXT2);
});
