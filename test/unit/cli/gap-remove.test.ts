/** `devd gap resource list|remove`: a wrong row can go, and a verifier's own rows end with it. */
import { describe, expect, test } from "bun:test";
import type { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { setup } from "./gap-merge.test.ts";

const KIND = "test-environment";
const REMOVED = "gap.resource-removed";

/** The tick step; loaded late so a tree without it fails by assertion, not by import. */
async function tickStep(): Promise<(ctx: { store: Store }) => void> {
  const mod = await import("../../../src/tick/verifier-rows.ts").catch(() => null);
  expect(mod).not.toBeNull();
  return mod?.endVerifierRows ?? (() => {});
}

function addSession(st: Store, id: string, role: "em" | "engineer", verifier?: true) {
  st.insertSession({
    session_id: id,
    name: id,
    role,
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: id,
    cwd: "/w",
    status: "running",
    started_at: 1,
    secret_hash: hashSessionSecret("s"),
    ...(verifier === true ? { verifier } : {}),
  });
}

const as = (id: string) => ({ DEVD_SESSION_ID: id, DEVD_SESSION_SECRET: "s" });

function world() {
  const s = setup();
  s.withStore((st) => {
    addSession(st, "em1", "em");
    addSession(st, "ver1", "engineer", true);
  });
  return s;
}

const removed = (s: ReturnType<typeof setup>) =>
  s.withStore((st) => st.eventsOfKind(REMOVED).map((e) => e.data));

describe("devd gap resource remove", () => {
  test("deletes a listed row with an audit event; a second remove fails", async () => {
    const s = world();
    await s.cli(["gap", "resource", "add", KIND, "stray-row"]);
    expect((await s.cli(["gap", "resource", "list"])).out).toBe(`${KIND} stray-row\n`);
    const r = await s.cli(["gap", "resource", "remove", KIND, "stray-row", "--reason", "typo"]);
    expect(r.code).toBe(0);
    expect((await s.cli(["gap", "resource", "list"])).out).toBe("");
    expect(removed(s)).toEqual([
      { project: "", kind: KIND, name: "stray-row", session: "owner", reason: "typo" },
    ]);
    const again = await s.cli(["gap", "resource", "remove", KIND, "stray-row"]);
    expect(again.code).not.toBe(0);
    expect(again.err).toContain("not listed");
  });

  test("refuses a row an open owner need names, and says who names it", async () => {
    const s = world();
    await s.cli(["gap", "resource", "add", KIND, "proof-host"]);
    await s.cli([
      "owner-need",
      "add",
      "A-1",
      "needs it",
      "--env",
      "K",
      "--kind",
      KIND,
      "--resource",
      "proof-host",
    ]);
    const r = await s.cli(["gap", "resource", "remove", KIND, "proof-host"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("owner need");
    expect(r.err).toContain("A-1");
    expect((await s.cli(["gap", "resource", "list"])).out).toContain("proof-host");
    expect(removed(s)).toEqual([]);
  });

  test("a verifier removes its own row, not a row an EM added, and a legacy row", async () => {
    const s = world();
    await s.cli(["gap", "resource", "add", KIND, "by-em"], as("em1"));
    await s.cli(["gap", "resource", "add", KIND, "by-ver"], as("ver1"));
    s.withStore((st) => st.addGapResource("", KIND, "legacy"));
    const refused = await s.cli(["gap", "resource", "remove", KIND, "by-em"], as("ver1"));
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("em1");
    expect((await s.cli(["gap", "resource", "remove", KIND, "by-ver"], as("ver1"))).code).toBe(0);
    expect((await s.cli(["gap", "resource", "remove", KIND, "legacy"], as("ver1"))).code).toBe(0);
    expect((await s.cli(["gap", "resource", "remove", KIND, "by-em"], as("em1"))).code).toBe(0);
  });

  test("refuses a merged-from name until it is unmerged", async () => {
    const s = world();
    await s.cli(["gap", "resource", "add", KIND, "one"]);
    await s.cli(["gap", "resource", "add", KIND, "two"]);
    await s.cli(["gap", "resource", "merge", KIND, "two", "one"]);
    const r = await s.cli(["gap", "resource", "remove", KIND, "two"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("unmerge");
  });
});

describe("a verifier's rows end with its session", () => {
  test("removes its unnamed row, keeps a named row and an EM row", async () => {
    const s = world();
    await s.cli(["gap", "resource", "add", KIND, "free"], as("ver1"));
    await s.cli(["gap", "resource", "add", KIND, "named"], as("ver1"));
    await s.cli(["gap", "resource", "add", KIND, "by-em"], as("em1"));
    await s.cli([
      "owner-need",
      "add",
      "A-1",
      "needs it",
      "--env",
      "K",
      "--kind",
      KIND,
      "--resource",
      "named",
    ]);

    const endVerifierRows = await tickStep();
    s.withStore((st) => endVerifierRows({ store: st }));
    expect(s.withStore((st) => st.allGapResources().length)).toBe(3);

    s.withStore((st) => st.recordSessionExit("ver1", "done"));
    s.withStore((st) => endVerifierRows({ store: st }));
    expect((await s.cli(["gap", "resource", "list"])).out).toBe(`${KIND} by-em\n${KIND} named\n`);
    expect(removed(s)).toEqual([
      { project: "", kind: KIND, name: "free", session: "ver1", reason: "session ended" },
    ]);
  });
});
