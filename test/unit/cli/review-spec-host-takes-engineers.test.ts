import { expect, test } from "bun:test";
import { draftRecords } from "../../../src/core/card-criteria.ts";

const card = (tag: string, host: string) =>
  `## Acceptance criteria\n\nC1 | kind: ${tag} | actor: verifier | host: ${host} | output: ~/o.txt | assert: It works.\n`;

test("a host outside the valid list is named, with the valid hosts", async () => {
  const mod = await import("../../../src/pmv/pmv.ts").catch(() => null);
  expect(mod?.proofClassFindings).toBeDefined();
  for (const tag of ["post-deploy", "e2e"]) {
    const out = (mod?.proofClassFindings(draftRecords(card(tag, "w1")), ["w2"]) ?? []).join("\n");
    expect(out).toContain("host w1");
    expect(out).toContain("Valid hosts: hq, local, w2");
    expect(mod?.proofClassFindings(draftRecords(card(tag, "w2")), ["w2"])).toEqual([]);
  }
});
