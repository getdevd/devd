import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;

async function rig() {
  const mod = await import("../../../src/tick/proposal.ts").catch(() => null);
  expect(mod?.recordProposal).toBeDefined();
  if (!mod) throw new Error("proposal module missing");
  const { closeProposal, recordProposal, remindProposals } = mod;
  const clock = new FakeClock(1_000);
  const s = Store.open(join(tempDir(), "devd.db"), clock);
  if (!s.ok) throw new Error(s.error.kind);
  const store = s.value;
  const id = recordProposal(store, {
    card: "MOX-1",
    project: "p",
    by: "eng-1",
    reason: "r",
    title: "t",
    body: "new",
    baseHash: "h",
    diff: "+ new",
  }).id;
  const pass = (minutes: number) => {
    clock.advance(minutes * MIN);
    remindProposals({ store }, "p");
  };
  const tl = () => store.pendingMessages(["tl:p"]).filter((m) => m.type === "message");
  const em = () => store.pendingMessages(["em"]);
  return { store, id, pass, tl, em, closeProposal };
}

describe("an unanswered proposal is reminded", async () => {
  test("none before 30 minutes, one TL reminder at 30, one EM message at 60, each once", async () => {
    const r = await rig();
    r.pass(29);
    expect(r.tl()).toHaveLength(0);
    r.pass(1);
    r.pass(1);
    expect(r.tl()).toHaveLength(1);
    expect(r.em()).toHaveLength(0);
    r.pass(29);
    r.pass(5);
    expect(r.tl()).toHaveLength(1);
    expect(r.em()).toHaveLength(1);
  });

  test("a proposal answered at 20 minutes gets no reminder", async () => {
    const r = await rig();
    r.pass(20);
    r.closeProposal(r.store, r.id, "rejected", "tl-1");
    r.pass(50);
    expect(r.tl()).toHaveLength(0);
    expect(r.em()).toHaveLength(0);
  });
});
