/** The capability check covers every project, so a pass runs it once, not once per project. */
import { expect, spyOn, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { recordOf } from "../../../src/machines/capabilities.ts";
import * as real from "../../../src/tick/capabilities.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

// A spy that runs the real function and counts each call.
const passSpy = spyOn(real, "capabilityPass");
const { produceStarts } = await import("../../../src/tick/rules.ts");

const CARD = `## Acceptance criteria

C1 | kind: post-deploy | actor: verifier | host: local | tools: tool-sqlite3 | output: ~/.devd/proofs/a.txt | assert: The table is read.
    * actor: verifier
    * tools: tool-sqlite3
    * output: ~/.devd/proofs/a.txt
`;

test("one pass over three projects runs the capability check once", async () => {
  const w = world(C1, null, undefined, { card: "A-1", project: "r" });
  const repo = w.ctx.config.projects?.r?.repo ?? "/r";
  Object.assign(w.ctx.config, {
    projects: {
      p: { repo, connection: "c" },
      q: { repo, connection: "c" },
      r: { repo, connection: "c" },
    },
  });
  const asked: string[][] = [];
  Object.assign(w.ctx.seams, {
    capabilityRun: async (_machine: string, items: readonly { key: string }[]) => {
      asked.push(items.map((i) => i.key));
      return Object.fromEntries(items.map((i) => [i.key, "true"]));
    },
  });
  w.store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "T",
    description: CARD,
    saved_at: 2,
  });
  w.engineer();
  w.land(C1);
  const records: string[] = [];
  const pass = async () => {
    // One context is one pass: a fresh object stands for the next pass.
    const ctx = { ...w.ctx, phase: (name: string) => void records.push(name) };
    for (const project of ["p", "q", "r"]) await produceStarts(project, ctx);
  };
  const capabilityRecords = () => records.filter((r) => r === "capabilities").length;

  await pass();
  expect(passSpy).toHaveBeenCalledTimes(1);
  expect(capabilityRecords()).toBe(1);
  const stored = w.store
    .eventsOfKind("machine.capabilities")
    .filter((e) => e.data.machine === "hq");
  expect(stored).toHaveLength(1);
  const hq = recordOf(stored[0]?.data ?? {});
  expect(hq.values["tool-sqlite3"]).toBe("true");
  expect(asked.flat()).toContain("tool-sqlite3");

  await pass();
  expect(passSpy).toHaveBeenCalledTimes(2);
  expect(capabilityRecords()).toBe(2);
});
