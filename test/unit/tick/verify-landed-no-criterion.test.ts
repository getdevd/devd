import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import { C1, C2, world } from "../../helpers/verify-landed-world.ts";

const TEXT =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: pre-merge | assert: Real run.\n";
const INSTALLED = { name: "devd", installed: true };
const NO_PAGE = { name: "local", base_url: "http://127.0.0.1:9" };

function plain(...args: Parameters<typeof world>) {
  const w = world(...args);
  w.store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "T",
    description: TEXT,
    saved_at: 2,
  });
  w.engineer();
  w.land(C1);
  return w;
}

const verdicts = (w: ReturnType<typeof plain>) => w.store.getPmvVerdict("A-1", C1);
const waits = (w: ReturnType<typeof plain>) => w.store.cardEventsOfKind("A-1", "verify.waits");

describe("a card with no verifier criterion waits for the deploy of its commit", () => {
  test("installed environment: no verdict and one wait until the tag holds the commit", async () => {
    let tag: string[] | null = [];
    const w = plain(C1, INSTALLED, undefined, undefined, { inTag: async () => tag });
    for (let i = 0; i < 3; i++) await w.run();
    expect(verdicts(w)).toBeNull();
    expect(waits(w)).toHaveLength(1);
    tag = null;
    await w.run();
    await w.run();
    expect(verdicts(w)).toBeNull();
    expect(waits(w)).toHaveLength(1);
    tag = [C1];
    await w.run();
    expect(verdicts(w)?.verdict).toBe("PASS");
    expect(verdicts(w)?.criteria).toBe("[]");
  });

  test("web environment: an older commit waits, the landed commit passes", async () => {
    const w = plain(C2);
    await w.run();
    expect(verdicts(w)).toBeNull();
    expect(waits(w)).toHaveLength(1);
    w.shown.body = C1;
    await w.run();
    expect(verdicts(w)?.verdict).toBe("PASS");
  });

  test("no_version_page passes in the first pass", async () => {
    const w = plain(C2, { ...NO_PAGE, no_version_page: true });
    await w.run();
    expect(verdicts(w)?.verdict).toBe("PASS");
    expect(waits(w)).toHaveLength(0);
  });

  test("a web environment with no version page waits and the config gap is told once", async () => {
    const w = plain(C1, NO_PAGE);
    await w.run();
    await w.run();
    expect(verdicts(w)).toBeNull();
    expect(waits(w)).toHaveLength(1);
    expect(w.store.eventsOfKind("verify.config-gap")).toHaveLength(1);
  });

  test("no pmv_environment: the PASS is stored at once with no wait", async () => {
    const w = plain(C1, null);
    await w.run();
    expect(verdicts(w)?.verdict).toBe("PASS");
    expect(waits(w)).toHaveLength(0);
  });

  test("a repo config that does not parse: no verdict and an error", async () => {
    const w = plain(C1);
    const repo = w.ctx.config.projects?.p?.repo ?? "";
    writeFileSync(join(repo, ".devd", "config.json"), "{ not json");
    await w.run();
    expect(verdicts(w)).toBeNull();
    expect(w.errors().length).toBeGreaterThan(0);
  });
});
