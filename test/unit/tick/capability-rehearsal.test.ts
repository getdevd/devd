/** A rehearsal runs before its card lands: the tick asks the machines about the tools its checks name. */
import { expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { recordOf } from "../../../src/machines/capabilities.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const CARD = `## Acceptance criteria

C1 | kind: post-deploy | actor: verifier | host: local | tools: tool-docker | output: ~/.devd/proofs/a.txt | assert: The container runs.
    * actor: verifier
    * tools: tool-docker
    * output: ~/.devd/proofs/a.txt
`;

/** An unlanded card: a gone Engineer and an open rehearsal request that names `tool-docker`. */
function rehearsing() {
  const w = world(C1);
  w.store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "T",
    description: CARD,
    saved_at: 2,
  });
  const id = crypto.randomUUID();
  w.store.insertSession({
    session_id: id,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: id,
    cwd: "/",
    status: "gone",
    started_at: 1_000,
  });
  const request = w.store.appendEvent("rehearsal.requested", {
    card: "A-1",
    session: id,
    checks: [{ n: 1, hash: "h", files: {} }],
    commits: [{ repo: null, commit: C1 }],
    frame: "f",
  });
  const asked: string[] = [];
  const answer = (value: "true" | "false" | "unknown") =>
    Object.assign(w.ctx.seams, {
      capabilityRun: async (_machine: string, items: readonly { key: string }[]) => {
        asked.push(...items.map((i) => i.key));
        return Object.fromEntries(items.map((i) => [i.key, value]));
      },
    });
  return { w, id, request, asked, answer };
}

const pass = async (w: ReturnType<typeof world>) => {
  const { produceStarts } = await import("../../../src/tick/rules.ts");
  await produceStarts("p", { ...w.ctx });
};
const rehearsalArgv = (w: ReturnType<typeof world>) =>
  w.spawned.filter((a) => a.includes("--rehearse"));

test("one pass asks hq for tool-docker, stores true and starts the rehearsal on hq", async () => {
  const { w, asked, answer } = rehearsing();
  answer("true");
  await pass(w);
  expect(asked).toContain("tool-docker");
  const hq = w.store.eventsOfKind("machine.capabilities").find((e) => e.data.machine === "hq");
  expect(recordOf(hq?.data ?? {}).values["tool-docker"]).toBe("true");
  expect(rehearsalArgv(w)).toHaveLength(1);
  expect(rehearsalArgv(w)[0]).toContain("hq");
  expect(w.store.listBlockers({ card: "A-1", all: true })).toHaveLength(0);
});

test("a request with a stored result is not asked about", async () => {
  const { w, id, request, asked, answer } = rehearsing();
  answer("true");
  w.store.appendEvent("rehearsal.result", {
    card: "A-1",
    request,
    session: id,
    ended: "no-report",
    entries: [],
    checks: [],
    frame: "f",
  });
  await pass(w);
  expect(asked).not.toContain("tool-docker");
  expect(rehearsalArgv(w)).toHaveLength(0);
});

test("a tool with no answer gives a blocker that says the check gave no answer", async () => {
  const { w, answer } = rehearsing();
  answer("unknown");
  await pass(w);
  expect(rehearsalArgv(w)).toHaveLength(0);
  const open = w.store.listBlockers({ card: "A-1", all: true });
  expect(open).toHaveLength(1);
  expect(open[0]?.detail).toContain("tool-docker (the check gave no answer)");
});
