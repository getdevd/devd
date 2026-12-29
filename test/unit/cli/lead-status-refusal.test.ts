import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A lead reaches its parent only by an ask or a reply; a plain tell is refused. */
const EM = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000a1";
const ENG = "00000000-0000-4000-8000-000000000001";
const GR = "00000000-0000-4000-8000-0000000000b1";

const base: NewSession = {
  session_id: ENG,
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: "p1",
  machine: "hq",
  runtime: "fake",
  handle: ENG,
  cwd: "/w",
  status: "running",
  started_at: 1,
};

function setup(operator = false) {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "m",
      projects: { p1: { repo: "/p" } },
      operator: { enabled: operator },
    }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession(base);
  store.insertSession({ ...base, session_id: EM, name: "em", role: "em", card_id: null });
  store.insertSession({ ...base, session_id: TL, name: "tl:p1", role: "tl", card_id: null });
  store.insertSession({ ...base, session_id: GR, name: "groomer", role: "groomer", card_id: null });
  const unexpected = async (): Promise<never> => {
    throw new Error("no session is started");
  };
  const runner: SessionRunner = {
    start: unexpected,
    resume: unexpected,
    stop: unexpected,
    idle: unexpected,
    pane: unexpected,
    sendKeys: unexpected,
    activity: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    once: unexpected,
    detach: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    status: async () => ok("running"),
  };
  async function cli(argv: readonly string[], session?: string) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        ...(session === undefined
          ? {}
          : { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session }),
      },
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
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  return { store, cli };
}

const OPS = "00000000-0000-4000-8000-0000000000c1";
const REFUSAL = "refused status: a lead reaches its parent only by devd ask";

function withOps(t: ReturnType<typeof setup>) {
  t.store.insertSession({ ...base, session_id: OPS, name: "ops", role: "operator", card_id: null });
}

describe("a lead's plain tell to its parent", () => {
  for (const operator of [false, true]) {
    for (const to of operator ? ["em", "ops", "owner"] : ["em", "owner"]) {
      test(`tell ${to} is refused (operator ${operator})`, async () => {
        const t = setup(operator);
        const r = await t.cli(["tell", to, "MOX-1 done"], TL);
        expect(r.code).toBe(1);
        expect(r.out).toContain(to === "owner" ? "escalate to the EM" : REFUSAL);
        expect(t.store.maxMessageId()).toBe(0);
      });
    }
    test(`the one-argument tell is refused (operator ${operator})`, async () => {
      const t = setup(operator);
      const r = await t.cli(["tell", "MOX-1 done"], TL);
      expect(r.code).toBe(1);
      expect(r.out).toContain(REFUSAL);
      expect(t.store.maxMessageId()).toBe(0);
    });
  }

  test("tell by the id or name of the em or operator session is refused", async () => {
    const t = setup(true);
    withOps(t);
    for (const to of [EM, "em", OPS, "ops"]) {
      const r = await t.cli(["tell", to, "x"], TL);
      expect(r.code).toBe(1);
      expect(r.out).toContain(REFUSAL);
    }
    expect(t.store.maxMessageId()).toBe(0);
  });

  test("an ask goes through", async () => {
    const t = setup();
    expect((await t.cli(["ask", "em", "may I park MOX-1?"], TL)).code).toBe(0);
    expect(t.store.getMessage(1)).toMatchObject({ type: "ask", to_addr: "em" });
  });

  test("a reply to an ask from em goes through", async () => {
    const t = setup();
    const id = t.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: TL,
      text: "q?",
    });
    const r = await t.cli(["tell", "em", "yes, parked", "--reply-to", String(id)], TL);
    expect(r.code).toBe(0);
    expect(t.store.getMessage(id + 1)).toMatchObject({ reply_to: id });
  });

  test("a tell to the own Engineer, and the EM's tell to the TL, go through", async () => {
    const t = setup();
    expect((await t.cli(["tell", "eng:A-1", "rebase"], TL)).code).toBe(0);
    expect((await t.cli(["tell", "tl:p1", "start MOX-2"], EM)).code).toBe(0);
  });

  test("a tell from the tick, outside any session, to em is stored", async () => {
    const t = setup();
    const r = await t.cli(["tell", "em", "devd tick: p1 park on A-1 expired"]);
    expect(r.code).toBe(0);
    expect(t.store.getMessage(1)).toMatchObject({ to_addr: "em", type: "message" });
  });
});
