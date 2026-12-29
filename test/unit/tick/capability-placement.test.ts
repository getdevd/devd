import { describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

type World = ReturnType<typeof world>;
type Values = Record<string, "true" | "false" | "unknown">;

const CRITERIA = (extra = "") =>
  `## Acceptance criteria

C1 | kind: post-deploy | actor: verifier | host: local | tools: staging-signin | output: ~/.devd/proofs/a.txt | assert: Sign in works.
    * actor: verifier
    * tools: staging-signin
    * output: ~/.devd/proofs/a.txt
C2 | kind: post-deploy | actor: verifier | host: local | tools: tool-sqlite3 | output: ~/.devd/proofs/b.txt | assert: The table is read.
    * actor: verifier
    * tools: tool-sqlite3
    * output: ~/.devd/proofs/b.txt
${extra}`;

const THIRD = `C3 | kind: post-deploy | actor: verifier | host: w1 | output: ~/.devd/proofs/c.txt | assert: On the worker.
`;

/** A landed card with the criteria text, two machines and no stored capability. */
function placed(extra = "") {
  const w = world();
  Object.assign(w.ctx.config, { machines: { hq: { slots: 4 }, w1: { slots: 4 } } });
  w.store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "T",
    description: CRITERIA(extra),
    saved_at: 2,
  });
  w.engineer();
  w.land(C1);
  return w;
}

/** Stores what a machine has; `staging-signin` is stored for project `p`. */
function has(w: World, machine: string, values: Values) {
  const { "staging-signin": staging, ...rest } = values;
  w.store.appendEvent("machine.capabilities", {
    machine,
    values: { browser: "true", ...rest },
    projects: { p: { "staging-signin": staging ?? "false", "tracker-key": "true" } },
  });
}

const verifierArgv = (w: World) => w.spawned.filter((a) => a.includes("--verifier"));
const blockers = (w: World) => w.store.listBlockers({ card: "A-1", all: true });

describe("verifier placement by capability", () => {
  test("HQ has both and a free slot: the verifier is ordered on HQ", async () => {
    const w = placed();
    has(w, "hq", { "staging-signin": "true", "tool-sqlite3": "true" });
    has(w, "w1", {});
    await w.run();
    const [argv] = verifierArgv(w);
    expect(argv).toBeDefined();
    expect(argv).toContain("hq");
    expect(argv).not.toContain("w1");
  });

  test("HQ has only the first and w1 has both: ordered on w1, never on HQ", async () => {
    const w = placed();
    has(w, "hq", { "staging-signin": "true", "tool-sqlite3": "false" });
    has(w, "w1", { "staging-signin": "true", "tool-sqlite3": "true" });
    await w.run();
    const [argv] = verifierArgv(w);
    expect(argv?.slice(argv.indexOf("--machine"), argv.indexOf("--machine") + 2)).toEqual([
      "--machine",
      "w1",
    ]);
    expect(argv).toContain("--no-hq");
    expect(blockers(w)).toHaveLength(0);
  });

  test("HQ has both and no free slot: nothing is ordered and no blocker opens", async () => {
    const w = placed();
    has(w, "hq", { "staging-signin": "true", "tool-sqlite3": "true" });
    has(w, "w1", {});
    Object.assign(w.ctx.config, { hq_verifier_slots: 0 });
    for (let i = 0; i < 3; i++) await w.run();
    expect(verifierArgv(w)).toHaveLength(0);
    expect(blockers(w)).toHaveLength(0);
  });

  test("no machine has both: nothing in 20 passes and exactly one blocker names each gap", async () => {
    const w = placed();
    has(w, "hq", { "staging-signin": "true", "tool-sqlite3": "false" });
    has(w, "w1", { "staging-signin": "false", "tool-sqlite3": "true" });
    for (let i = 0; i < 20; i++) await w.run();
    expect(verifierArgv(w)).toHaveLength(0);
    const open = blockers(w);
    expect(open).toHaveLength(1);
    expect(open[0]?.cause).toBe("missing capability staging-signin, tool-sqlite3");
    expect(open[0]?.detail).toContain("hq lacks tool-sqlite3");
    expect(open[0]?.detail).toContain("w1 lacks staging-signin");
  });

  test("a criterion with host: w1 makes HQ unfit even when HQ has both", async () => {
    const w = placed(THIRD);
    has(w, "hq", { "staging-signin": "true", "tool-sqlite3": "true" });
    has(w, "w1", { "staging-signin": "false", "tool-sqlite3": "true" });
    await w.run();
    expect(verifierArgv(w)).toHaveLength(0);
    expect(blockers(w)).toHaveLength(1);
  });

  test("a name that is unknown on every machine opens the could-not-run blocker", async () => {
    const w = placed();
    has(w, "hq", { "staging-signin": "unknown", "tool-sqlite3": "unknown" });
    has(w, "w1", { "staging-signin": "unknown", "tool-sqlite3": "unknown" });
    await w.run();
    expect(blockers(w).map((b) => b.cause)).toEqual(["capability check could not run"]);
  });

  test("the blocker closes after w1 gets the capability, and the verifier is ordered on w1", async () => {
    const { blockerPass } = await import("../../../src/tick/blocker-pass.ts");
    const w = placed();
    has(w, "hq", { "staging-signin": "true", "tool-sqlite3": "false" });
    has(w, "w1", { "staging-signin": "false", "tool-sqlite3": "true" });
    await w.run();
    expect(blockers(w).filter((b) => b.state !== "closed")).toHaveLength(1);
    has(w, "w1", { "staging-signin": "true", "tool-sqlite3": "true" });
    await blockerPass(w.ctx);
    expect(blockers(w).filter((b) => b.state !== "closed")).toHaveLength(0);
    await w.run();
    expect(verifierArgv(w)[0]).toContain("w1");
  });

  test("a fitting worker with no free slot is passed over for the next fitting worker", async () => {
    const w = placed();
    Object.assign(w.ctx.config, {
      machines: { hq: { slots: 4 }, w1: { slots: 1 }, w2: { slots: 4 } },
    });
    w.store.insertSession({
      session_id: "busy",
      name: "eng:Z-9",
      role: "engineer",
      card_id: "Z-9",
      project: "p",
      machine: "w1",
      runtime: "fake",
      handle: "busy",
      cwd: "/x",
      status: "running",
      started_at: 1,
    });
    has(w, "hq", { "staging-signin": "false", "tool-sqlite3": "false" });
    has(w, "w1", { "staging-signin": "true", "tool-sqlite3": "true" });
    has(w, "w2", { "staging-signin": "true", "tool-sqlite3": "true" });
    await w.run();
    const [argv] = verifierArgv(w);
    expect(argv?.slice(argv.indexOf("--machine"), argv.indexOf("--machine") + 2)).toEqual([
      "--machine",
      "w2",
    ]);
  });

  test("a card with no capability name is placed as before", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    await w.run();
    expect(verifierArgv(w)).toHaveLength(1);
    expect(w.store.listBlockers({ all: true })).toHaveLength(0);
  });
});
