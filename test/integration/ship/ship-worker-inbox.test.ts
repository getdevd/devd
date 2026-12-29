import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { err } from "../../../src/core/result.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { HqWorld, SESSION_ENV } from "../../helpers/hq-world.ts";

// A ship call has a 30 s deadline it never reaches here: each refuses before git work or the
// gate. The longest test chain is three ship calls, 90 s, plus the start's git work (under
// 15 s each). The budget in the manifest and the timeout below stay above that sum.
setDefaultTimeout(110_000);

const HQ = { host: "hq.example.invalid", user: "dev", key: "/keys/id" };

test("ship on a worker asks HQ and refuses for a parent message or an HQ failure", async () => {
  const t = await engineerRepo();
  await t.spawn("A-1");
  const home = join(t.repo.home, ".devd", "config.json");
  writeFileSync(home, JSON.stringify({ ...JSON.parse(readFileSync(home, "utf8")), hq: HQ }));
  const wt = t.worktree("A-1");
  const hq = new HqWorld(t.clock);
  // HQ's Engineer session for the card being shipped: the question must reach its inbox.
  const asA1 = {
    ...SESSION_ENV,
    DEVD_SESSION_ID: "77777777-7777-4777-8777-777777777777",
    DEVD_CARD: "A-1",
  };
  hq.store((st) => {
    st.insertSession({
      session_id: asA1.DEVD_SESSION_ID,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "devd",
      machine: "w1",
      runtime: "claude",
      handle: asA1.DEVD_SESSION_ID,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    st.setSessionSecretHash(asA1.DEVD_SESSION_ID, hashSessionSecret(asA1.DEVD_SESSION_SECRET));
  });
  const ship = async (transport: Transport) => {
    const c = t.depsOf(wt, asA1);
    const code = await shipCommand(["A-1", "--project", "p1"], { ...c.deps, transport });
    return { code, out: c.out() };
  };
  const { shipCommand } = await import("../../../src/cli/ship.ts");
  hq.store((st) =>
    st.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:devd",
      to: "eng:A-1",
      text: "plan",
    }),
  );
  // A parent message for another Engineer does not matter to this card.
  hq.store((st) =>
    st.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:devd",
      to: "eng:MOX-1",
      text: "other",
    }),
  );
  const held = await ship(hq);
  expect(held.code).toBe(1);
  expect(held.out).toContain("devd ack");
  // The Engineer acks through the worker's own ack command, which goes to HQ.
  const ids = hq.store((st) => st.pendingMessages(["eng:A-1"]).map((m) => String(m.id)));
  const c = t.depsOf(wt, asA1);
  const { ackCommand } = await import("../../../src/cli/messages.ts");
  expect(await ackCommand(ids, { ...c.deps, transport: hq })).toBe(0);
  const none = await ship(hq);
  expect(none.out).not.toContain("unacknowledged");
  expect(none.out).toContain("devd verify");
  // Only the message question fails; the ledger calls still reach HQ.
  const down = await ship({
    exec: async (machine, argv, opts) =>
      argv.includes("inbox")
        ? err({ kind: "unreachable", detail: "no route" })
        : hq.exec(machine, argv, opts),
  });
  expect(down.code).toBe(1);
  expect(down.out).toContain("HQ cannot be reached");
});
