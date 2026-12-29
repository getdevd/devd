import { describe, expect, spyOn, test } from "bun:test";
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

const EM = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000a1";
const ENG = "00000000-0000-4000-8000-000000000001";
const NP = "00000000-0000-4000-8000-0000000000c1";
const NPT = "00000000-0000-4000-8000-0000000000c2";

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

function setup() {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", projects: { p1: { repo: "/p" }, other: { repo: "/o" } } }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession(base);
  store.insertSession({ ...base, session_id: EM, name: "em", role: "em", card_id: null });
  store.insertSession({ ...base, session_id: TL, name: "tl:p1", role: "tl", card_id: null });
  store.insertSession({ ...base, session_id: NP, name: "eng:A-9", card_id: "A-9", project: null });
  store.insertSession({
    ...base,
    session_id: NPT,
    name: "tl:none",
    role: "tl",
    card_id: null,
    project: null,
  });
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

const VERBS: ("ask" | "tell")[] = ["ask", "tell"];
const sentType = (v: "ask" | "tell") => (v === "ask" ? "ask" : "message");

/** Runs one send and returns the stored row, the routed events and the owner push spy count. */
async function run(t: ReturnType<typeof setup>, argv: string[], session?: string) {
  const spy = spyOn(Store.prototype, "pushToOwner");
  try {
    const before = t.store.maxMessageId();
    const res = await t.cli(argv, session);
    const id = t.store.maxMessageId();
    return {
      res,
      added: id - before,
      stored: id > before ? t.store.getMessage(id) : null,
      events: t.store.eventsOfKind("ask.routed"),
      pushes: spy.mock.calls.length,
    };
  } finally {
    spy.mockRestore();
  }
}

describe("a TL send to the owner is refused: escalate to the EM", () => {
  const CASES: ["ask" | "tell", string[]][] = [
    ["ask", []],
    ["ask", ["--class", "goal"]],
    ["ask", ["--class", "verify-reset"]],
    ["ask", ["--class", "RELEASE"]],
  ];
  test.each(["", "goal", "verify-reset", "RELEASE"])(
    "tell with class %j from a TL is refused",
    async (cls) => {
      const t = setup();
      const r = await run(t, ["tell", "owner", "x", ...(cls === "" ? [] : ["--class", cls])], TL);
      expect(r.res.code).toBe(1);
      expect(r.res.out).toContain("escalate to the EM");
      expect(r.added).toBe(0);
    },
  );
  test.each(CASES)("%s %j is refused and sends nothing", async (verb, extra) => {
    const t = setup();
    const r = await run(t, [verb, "owner", "x", ...extra], TL);
    expect(r.res.code).toBe(1);
    expect(r.res.out).toContain("escalate to the EM");
    expect(r.added).toBe(0);
    expect(r.events).toHaveLength(0);
    expect(r.pushes).toBe(0);
  });
});

describe("an Engineer send above the parent", () => {
  const CASES: ["ask" | "tell", string, string[]][] = [
    ["tell", "em", []],
    ["ask", "owner", []],
    ["ask", "owner", ["--class", "RELEASE"]],
    ["tell", "owner", []],
    ["tell", "owner", ["--class", "RELEASE"]],
    ["ask", "em", []],
    ["ask", "tl:other", []],
    ["tell", "tl:other", []],
  ];
  test.each(CASES)("%s %s %j lands at the TL", async (verb, to, extra) => {
    const t = setup();
    const r = await run(t, [verb, to, "x", ...extra], ENG);
    expect(r.res.code).toBe(0);
    expect(r.added).toBe(1);
    expect(r.stored).toMatchObject({ to_addr: "tl:p1", text: "x", type: sentType(verb) });
    expect(r.events).toHaveLength(1);
    expect(r.events[0]?.data).toMatchObject({ message: r.stored?.id, routed_from: to });
    expect(r.pushes).toBe(0);
  });

  test.each(["tl", "tl:p1"])(
    "ask %s from an Engineer goes to its TL with no route event",
    async (to) => {
      const t = setup();
      const r = await run(t, ["ask", to, "x"], ENG);
      expect(r.res.code).toBe(0);
      expect(r.stored).toMatchObject({ to_addr: "tl:p1", text: "x", type: "ask" });
      expect(r.events).toHaveLength(0);
    },
  );

  const NOPARENT: [string, string, string, string[]][] = [
    ["Engineer", "no class", NP, []],
    ["Engineer", "RELEASE", NP, ["--class", "RELEASE"]],
    ["TL", "no class", NPT, []],
    ["TL", "RELEASE", NPT, ["--class", "RELEASE"]],
  ];
  test.each(NOPARENT)(
    "a %s with no project is refused: no parent, %s",
    async (who, _class, session, extra) => {
      const t = setup();
      const r = await run(t, ["ask", "owner", "x", ...extra], session);
      expect(r.res.code).toBe(1);
      // A TL never reaches the owner, so its refusal comes before the parent lookup.
      expect(r.res.err).toContain(who === "TL" ? "escalate to the EM" : "no parent");
      expect(r.stored).toBeNull();
      expect(r.pushes).toBe(0);
    },
  );
});

describe("sideways sends are refused", () => {
  for (const verb of VERBS) {
    test(`${verb}: an Engineer to another Engineer names the TL`, async () => {
      const t = setup();
      const r = await run(t, [verb, "eng:MOX-1", "x"], ENG);
      expect(r.res.code).toBe(1);
      expect(r.res.err).toContain("tl:p1");
      expect(r.added).toBe(0);
      expect(r.stored).toBeNull();
      expect(r.events).toHaveLength(0);
    });
    test(`${verb}: a TL to another TL names the EM`, async () => {
      const t = setup();
      const r = await run(t, [verb, "tl:other", "x"], TL);
      expect(r.res.code).toBe(1);
      expect(r.res.err).toContain("send to em, your parent");
      expect(r.added).toBe(0);
      expect(r.stored).toBeNull();
      expect(r.events).toHaveLength(0);
    });
  }
});

describe("the EM sends as addressed", () => {
  test.each(["eng:MOX-1", "tl:p1"])("tell %s is stored unchanged", async (to) => {
    const t = setup();
    const r = await run(t, ["tell", to, "x"], EM);
    expect(r.res.code).toBe(0);
    expect(r.stored?.to_addr).toBe(to);
    expect(r.events).toHaveLength(0);
  });
});
