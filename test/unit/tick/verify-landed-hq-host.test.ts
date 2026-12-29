import { describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const HQ_TEXT =
  "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live on HQ.\n   host: hq\n   run: x\n   pass: y\n";

function hqWorld() {
  const w = world();
  w.store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "T",
    description: HQ_TEXT,
    saved_at: 2,
  });
  w.engineer();
  w.land(C1);
  return w;
}

function otherHqVerifier(w: ReturnType<typeof world>, card = "B-1") {
  const id = crypto.randomUUID();
  w.store.insertSession({
    session_id: id,
    name: `ver:${card}`,
    role: "engineer",
    card_id: card,
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: id,
    cwd: tempDir(),
    status: "running",
    started_at: 1_000,
    verifier: true,
  });
}

describe("verifier of a card with a post-deploy host: hq criterion", () => {
  test("starts on HQ and not through the fleet", async () => {
    const w = hqWorld();
    await w.run();
    expect(w.spawned).toHaveLength(1);
    const argv = w.spawned[0] ?? [];
    expect(argv.slice(argv.indexOf("--machine"), argv.indexOf("--machine") + 2)).toEqual([
      "--machine",
      "hq",
    ]);
    expect(argv).not.toContain("--no-hq");
  });

  test("waits as a deferral while HQ holds its verifier limit, and starts when it is raised", async () => {
    const w = hqWorld();
    otherHqVerifier(w);
    await w.run();
    expect(w.spawned).toHaveLength(0);
    expect(w.store.eventsOfKind("tick.deferral").length).toBeGreaterThan(0);
    expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
    w.ctx.config.hq_verifier_slots = 2;
    await w.run();
    expect(w.spawned).toHaveLength(1);
  });

  test("an HQ Engineer fills no verifier slot: two verifiers of two slots defer the third", async () => {
    const w = hqWorld();
    w.ctx.config.hq_verifier_slots = 2;
    otherHqVerifier(w, "B-1");
    otherHqVerifier(w, "B-2");
    await w.run();
    expect(w.spawned).toHaveLength(0);
    const deferrals = w.store.eventsOfKind("tick.deferral").map((e) => JSON.stringify(e.data));
    expect(deferrals.some((d) => d.includes("2 of 2 HQ verifier slots are in use"))).toBe(true);
  });
});
