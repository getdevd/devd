import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

function withText(text: string) {
  const w = world(C1, null);
  w.store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "T",
    description: text,
    saved_at: 2,
  });
  w.engineer();
  w.land(C1);
  return w;
}

const fixture = (name: string) =>
  readFileSync(join(import.meta.dir, "../../fixtures/criteria", name), "utf8");

describe("a card whose criteria cannot be read holds", () => {
  test("an old numbered line stores no PASS and holds with the reason", async () => {
    const w = withText(
      "## Acceptance criteria\n\nC1 | kind: unit | assert: A.\n**2.** [post-deploy] Staging.\n",
    );
    await w.run();
    expect(w.store.getPmvVerdict("A-1", C1)).toBeNull();
    const errors = w.errors().join("\n");
    expect(errors).toContain("the card's criteria cannot be read");
    expect(errors).toContain("line 4");
    expect(errors).not.toContain('"stage":"spawn"');
  });

  test("the real AGX-334 text with its bold post-deploy line holds", async () => {
    const w = withText(fixture("AGX-334.before.md"));
    await w.run();
    expect(w.store.getPmvVerdict("A-1", C1)).toBeNull();
    expect(w.errors().join("\n")).toContain("not a criterion record");
  });

  test("the hold is recorded once for the same reason", async () => {
    const w = withText("## Acceptance criteria\n\nnone\n");
    await w.run();
    await w.run();
    expect(w.store.getPmvVerdict("A-1", C1)).toBeNull();
    expect(w.errors().filter((e) => e.includes("cannot be read"))).toHaveLength(1);
  });
});

describe("a card whose criteria read", () => {
  test("the record form of the AGX-335 text starts a verifier for its post-deploy criterion", async () => {
    const w = withText(fixture("AGX-335.records.md"));
    await w.run();
    expect(w.store.getPmvVerdict("A-1", C1)).toBeNull();
    // The pass moved on to start the verifier for criterion 10 (this world has none to spawn).
    expect(w.errors().join("\n")).toContain('"stage":"spawn"');
    expect(w.errors().join("\n")).not.toContain("cannot be read");
  });

  test("a card with no criteria section keeps its PASS", async () => {
    const w = withText("## Goal\n\ng\n");
    await w.run();
    expect(w.store.getPmvVerdict("A-1", C1)?.verdict).toBe("PASS");
  });
});
