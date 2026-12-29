import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import * as messages from "../../../src/cli/messages.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ENG = "00000000-0000-4000-8000-000000000001";
const EM = "00000000-0000-4000-8000-0000000000e1";

const base: NewSession = {
  session_id: ENG,
  name: "eng:MOX-1",
  role: "engineer",
  card_id: "MOX-1",
  project: "p1",
  machine: "hq",
  runtime: "fake",
  handle: ENG,
  cwd: "/w",
  status: "running",
  started_at: 1,
};

/** An asker session with the given row changes; the EM answers its ask. */
async function answerAsk(change: Partial<NewSession> | null, idle = false, historical = false) {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  if (historical) insertOpen(store, { ...base, session_id: "old-session", status: "gone" });
  if (change !== null) {
    insertOpen(store, { ...base, ...change, cwd: home, status: "running" });
    if (change.status === "gone") store.recordSessionExit(ENG, "stop");
  }
  if (idle) store.setIdleSince(ENG, 100);
  insertOpen(store, { ...base, session_id: EM, name: "em", role: "em", card_id: null });
  const from = change === null ? "owner" : historical ? base.name : ENG;
  const ask = store.addMessage({ kind: "session-ask", type: "ask", from, to: EM, text: "q" });
  const runner = new StubRunner();
  let out = "";
  let err = "";
  let recovered = 0;
  const deps: CliDeps = {
    clock,
    env: { HOME: home, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: EM },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    codeHost: () => {
      throw new Error("no code host");
    },
    git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
    readStdin: async () => "",
    recoverFor: async () => {
      recovered += 1;
      return [];
    },
  };
  const deliveries: string[] = [];
  // The base revision has no delivery seam. Run its real command so the gone-case
  // regression can prove the behavior change; delivery assertions still require the seam.
  const compatible: {
    answerCommandWith?: (fn: typeof messages.deliver) => typeof messages.answerCommand;
  } = messages;
  const withDelivery = compatible.answerCommandWith;
  const command =
    withDelivery?.(async (deliveryDeps, verb, target) => {
      deliveries.push(target);
      await messages.deliver(deliveryDeps, verb, target);
    }) ?? messages.answerCommand;
  const code = await command([String(ask), "the answer"], deps);
  const reply = store.messagesOf([from]).find((m) => m.reply_to === ask);
  await tickPass(
    deps,
    {},
    { store, runner, clock, lockDir: join(home, "locks"), rolesDir: home },
    main,
  );
  return { code, out, err, recovered, ask, reply, deliveries, resumes: runner.resumes };
}

describe("devd answer to a gone asker", () => {
  test("a gone asker is not restarted, the resume command is printed and the answer is stored", async () => {
    const r = await answerAsk({ status: "gone" });
    expect(r.code).toBe(1);
    expect(r.out).toBe(`answered ${r.ask}\n`);
    expect(r.recovered).toBe(0);
    expect(r.err).toContain(
      "not delivered: eng:MOX-1 is stopped; to deliver, run: devd resume eng:MOX-1 --message 'the answer'",
    );
    expect(r.reply?.text).toBe("the answer");
    expect(r.resumes).toEqual([]);
  });

  test("an asker with no session row is answered and gets no warning", async () => {
    const r = await answerAsk(null);
    expect(r.code).toBe(0);
    expect(r.err).not.toContain("is gone");
    expect(r.reply?.text).toBe("the answer");
    expect(r.deliveries).toEqual([]);
    expect(r.resumes).toEqual([]);
  });

  test("an idle asker is recovered once", async () => {
    const r = await answerAsk({}, true);
    expect(r.code).toBe(0);
    expect(r.recovered).toBe(0);
    expect(r.resumes).toEqual([ENG]);
    expect(r.err).not.toContain("is gone");
  });

  test("a live asker that is not idle is not recovered and gets no warning", async () => {
    const r = await answerAsk({});
    expect(r.code).toBe(0);
    expect(r.recovered).toBe(0);
    expect(r.err).not.toContain("is gone");
    expect(r.deliveries).toEqual([]);
    expect(r.resumes).toEqual([]);
  });

  test("a historical gone row does not shadow a live idle asker by name", async () => {
    const r = await answerAsk({}, true, true);
    expect(r.code).toBe(0);
    expect(r.deliveries).toEqual([]);
    expect(r.recovered).toBe(0);
    expect(r.resumes).toEqual([ENG]);
    expect(r.err).not.toContain("is gone");
  });
});
