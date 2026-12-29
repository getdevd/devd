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

function setup() {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", projects: { p1: { repo: "/p" } } }),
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

const VERBS: ("ask" | "tell")[] = ["ask", "tell"];
const ROLES: [string, string, string][] = [
  ["an Engineer", ENG, "tl:p1"],
  ["a groomer", GR, "tl:p1"],
  ["a TL", TL, "em"],
];

describe("the one-argument send goes to the parent", () => {
  for (const [who, session, to] of ROLES) {
    for (const verb of VERBS) {
      test(`${verb} as ${who} is stored for ${to}`, async () => {
        const t = setup();
        const res = await t.cli([verb, "x"], session);
        if (verb === "tell" && who === "a TL") {
          expect(res.code).toBe(1);
          expect(res.out).toContain("refused status: a lead reaches its parent only by");
          expect(t.store.maxMessageId()).toBe(0);
          return;
        }
        expect(res.code).toBe(0);
        expect(t.store.maxMessageId()).toBe(1);
        const m = t.store.getMessage(t.store.maxMessageId());
        expect(m).toMatchObject({
          type: verb === "ask" ? "ask" : "message",
          text: "x",
          to_addr: to,
        });
      });
    }
  }

  const TAGS: ["ask" | "tell", string][] = [
    ["ask", "BLOCKED"],
    ["tell", "SUMMARY"],
  ];
  for (const [verb, tag] of TAGS) {
    test(`${verb} as the EM takes the lead route`, async () => {
      const t = setup();
      expect(
        (await t.cli([verb, "x", ...(verb === "tell" ? ["--kind", "owner-finding"] : [])], EM))
          .code,
      ).toBe(0);
      expect(t.store.maxMessageId()).toBe(1);
      const m = t.store.getMessage(t.store.maxMessageId());
      expect(m).toMatchObject({
        type: verb === "ask" ? "ask" : "message",
        text: `${tag}\nx`,
        to_addr: "owner",
      });
    });
  }

  for (const verb of VERBS) {
    test(`${verb} outside a session is refused and stores nothing`, async () => {
      const t = setup();
      const res = await t.cli([verb, "x"]);
      expect(res.code).not.toBe(0);
      expect(res.err).toContain("two-argument");
      expect(t.store.maxMessageId()).toBe(0);
    });

    test(`${verb} with two arguments is unchanged`, async () => {
      const t = setup();
      expect((await t.cli([verb, "tl:p1", "x"], EM)).code).toBe(0);
      expect(t.store.maxMessageId()).toBe(1);
      const m = t.store.getMessage(t.store.maxMessageId());
      expect(m).toMatchObject({
        type: verb === "ask" ? "ask" : "message",
        text: "x",
        to_addr: "tl:p1",
      });
    });
  }

  for (const verb of VERBS) {
    test(`${verb} with the text "lead" as the EM is a one-argument send`, async () => {
      const t = setup();
      expect(
        (await t.cli([verb, "lead", ...(verb === "tell" ? ["--kind", "owner-finding"] : [])], EM))
          .code,
      ).toBe(0);
      expect(t.store.maxMessageId()).toBe(1);
      expect(t.store.getMessage(1)?.text).toEndWith("\nlead");
    });
  }
});
