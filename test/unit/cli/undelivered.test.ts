/** A send to a stopped session exits non-zero and says how to deliver; a session that cannot act gets no command. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { type ExitReason, type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ENG = "00000000-0000-4000-8000-000000000001";
const TL = "00000000-0000-4000-8000-000000000003";
const NEW = "00000000-0000-4000-8000-000000000002";

const engineer: NewSession = {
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

function world(opts: {
  status: "gone" | "running";
  card?: "Done";
  replaced?: boolean;
  exit?: ExitReason | null;
}) {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  insertOpen(store, { ...engineer, cwd: home });
  if (opts.status === "gone")
    store.recordSessionExit(ENG, opts.exit === undefined ? "blocked" : opts.exit);
  if (opts.replaced)
    insertOpen(store, { ...engineer, session_id: NEW, handle: NEW, cwd: home, started_at: 2 });
  if (opts.card !== undefined)
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("MOX-1"),
      title: "t",
      state_id: "s-done",
      state_name: "Done",
      url: "",
      refreshed_at: 5_000,
    });
  const runner = new StubRunner();
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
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
    recoverFor: async () => [],
  };
  return {
    store,
    run: async (argv: string[]) => {
      const code = await main(argv, deps);
      return { code, out, err };
    },
    resumes: () => runner.resumes,
  };
}

const RESUME = "devd resume eng:MOX-1 --message 'Use the second approach.'";

describe("a send to a stopped session", () => {
  test("a tell exits non-zero, keeps the message and prints the resume command", async () => {
    const w = world({ status: "gone" });
    const r = await w.run(["tell", "eng:MOX-1", "Use the second approach."]);
    expect(r.code).toBe(1);
    expect(r.err).toBe(
      `devd tell: not delivered: eng:MOX-1 is stopped; to deliver, run: ${RESUME}\n`,
    );
    expect(w.store.pendingMessages(["eng:MOX-1"])).toHaveLength(1);
    expect(w.resumes()).toEqual([]);
  });

  test("an answer to the ask of a stopped Engineer does the same", async () => {
    const w = world({ status: "gone" });
    const ask = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: ENG,
      to: "tl:p1",
      text: "which?",
    });
    const r = await w.run(["answer", String(ask), "Use the second approach."]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`not delivered: eng:MOX-1 is stopped; to deliver, run: ${RESUME}`);
    expect(w.resumes()).toEqual([]);
  });

  test("a session whose card is Done gets the cannot-act line and no command", async () => {
    const w = world({ status: "gone", card: "Done" });
    const r = await w.run(["tell", "eng:MOX-1", "Use the second approach."]);
    expect(r.code).toBe(1);
    expect(r.err).toBe("devd tell: not delivered: eng:MOX-1 cannot act: MOX-1 is closed\n");
    expect(r.err).not.toContain("devd resume");
  });

  test("a session replaced by a newer one gets the cannot-act line and no command", async () => {
    const w = world({ status: "gone", replaced: true });
    const r = await w.run(["tell", ENG, "Use the second approach."]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("was replaced by a newer session");
    expect(r.err).not.toContain("devd resume");
  });

  test("an ask to a stopped Engineer does the same", async () => {
    const w = world({ status: "gone" });
    const r = await w.run(["ask", "eng:MOX-1", "Which approach?"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("not delivered: eng:MOX-1 is stopped");
  });

  test("a stopped TL gets the text in the printed command", async () => {
    const w = world({ status: "gone" });
    insertOpen(w.store, {
      ...engineer,
      session_id: TL,
      handle: TL,
      name: "tl:p1",
      role: "tl",
      card_id: null,
      cwd: "/w",
      started_at: 3,
    });
    w.store.recordSessionExit(TL, "stop");
    const r = await w.run(["tell", "tl:p1", "it's here"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("devd resume tl:p1 --message 'it'\\''s here'");
  });

  test("an Engineer that the tick resumes for the message exits 0 and prints nothing", async () => {
    const w = world({ status: "gone", exit: null });
    const r = await w.run(["tell", "eng:MOX-1", "Use the second approach."]);
    expect(r.code).toBe(0);
    expect(r.err).not.toContain("not delivered");
  });

  test("the same Engineer is held while its TL is stopped", async () => {
    const w = world({ status: "gone", exit: null });
    insertOpen(w.store, {
      ...engineer,
      session_id: TL,
      handle: TL,
      name: "tl:p1",
      role: "tl",
      card_id: null,
      cwd: "/w",
      started_at: 3,
    });
    w.store.recordSessionExit(TL, "stop");
    const r = await w.run(["tell", "eng:MOX-1", "Use the second approach."]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("not delivered: eng:MOX-1 is stopped");
  });

  test("a running target is unchanged", async () => {
    const w = world({ status: "running" });
    const r = await w.run(["tell", "eng:MOX-1", "Use the second approach."]);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
  });
});
