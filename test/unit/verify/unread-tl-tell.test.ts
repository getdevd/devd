import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import type { VerifyError, VerifyOutcome } from "../../../src/verify/verify.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { HQ_SSH, HqWorld, SESSION_ENV } from "../../helpers/hq-world.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

let home: string;
let check: string;
let fake: FakeTracker;
let next: VerifyError | null;
let n = 0;
let checks = 0;

beforeEach(() => {
  checks = 0;
  home = tempDir("verify-reset-roles-");
  mkdirSync(join(home, ".devd"));
  check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      verify_failure_limit: 3,
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "DEVD_TEST_KEY",
          states: { ready: "Queued", in_progress: "Doing", in_review: "Checking", done: "Done" },
        },
      },
      projects: { p: { repo: "/r/o/one", connection: "one" } },
    }),
  );
  fake = new FakeTracker([{ id: "doing", name: "Doing" }]);
  fake.put("A-1", "Doing", "one", "", { rank: 1 });
  next = null;
});

function withStore<T>(f: (s: Store) => T): T {
  const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
  if (!s.ok) throw new Error(s.error.kind);
  try {
    return f(s.value);
  } finally {
    s.value.close();
  }
}

async function devd(
  args: readonly string[],
  env: Record<string, string> = {},
  transport?: HqWorld,
) {
  let out = "";
  let err = "";
  const never = (what: string) => () => {
    throw new Error(`devd verify never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, DEVD_TEST_KEY: "k", ...env },
    cwd: markCheckout(home),
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: fakeFactory({ one: fake }).factory,
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    ...(transport === undefined ? {} : { transport }),
    verifyCard: async (): Promise<VerifyOutcome> => {
      checks++;
      return { result: null, error: next };
    },
  };
  const code = await main(["verify", ...args], deps);
  return { code, out, err };
}

function engineer(): string {
  const id = `s${++n}`;
  withStore((s) => {
    s.insertSession({
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1_000 + n,
    });
    s.setSessionSecretHash(id, hashSessionSecret("sec"));
  });
  return id;
}

function tell(from: string, to: string, acked = false): number {
  return withStore((s) =>
    s.addMessage({ kind: "session-tell", type: "message", from, to, text: "SECRET-TEXT", acked }),
  );
}

async function run(id: string) {
  next = null;
  checks = 0;
  const res = await devd(["--card", "A-1", "--check", check], {
    DEVD_SESSION_ID: id,
    DEVD_SESSION_SECRET: "sec",
  });
  return res;
}

describe("verify and the TL's unread tells", () => {
  test("an unacked tell from the TL refuses, names devd inbox and the id, not the text", async () => {
    const id = engineer();
    const msg = tell("tl:p", id);
    const second = tell("tl:p", "eng:A-1");
    const res = await run(id);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("devd inbox");
    expect(res.err).toContain(`${msg}, ${second}`);
    expect(res.err).not.toContain("SECRET-TEXT");
    expect(res.err.trim().split("\n")).toHaveLength(1);
    expect(checks).toBe(0);
  });

  test("a tell sent to the role name refuses too", async () => {
    const id = engineer();
    tell("tl:p", "eng:A-1");
    expect((await run(id)).err).toContain("devd inbox");
    expect(checks).toBe(0);
  });

  test("verify starts when the tell is acked", async () => {
    const id = engineer();
    tell("tl:p", id, true);
    await run(id);
    expect(checks).toBe(1);
  });

  test("verify starts when there is no tell", async () => {
    await run(engineer());
    expect(checks).toBe(1);
  });

  test("verify starts when the tell is from another sender", async () => {
    const id = engineer();
    tell("tl:other", id);
    tell("em", id);
    await run(id);
    expect(checks).toBe(1);
  });

  test("verify starts when the tell is to another session", async () => {
    const id = engineer();
    tell("tl:p", "eng:B-2");
    await run(id);
    expect(checks).toBe(1);
  });
});

const TL_UUID = "729ecb71-8b14-49be-a267-2b82661beeff";

/** A worker whose HQ holds the inbox: the worker store has the Engineer row and no messages. */
describe("verify on a worker asks HQ for the TL's unread tells", () => {
  function setup() {
    const world = new HqWorld(new FakeClock(1_000));
    world.store((s) => {
      s.setSessionSecretHash(SESSION_ENV.DEVD_SESSION_ID, hashSessionSecret("test-secret"));
      s.insertSession({
        session_id: TL_UUID,
        name: "tl:devd",
        role: "tl",
        card_id: null,
        project: "devd",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/w",
        status: "running",
        started_at: 1,
      });
    });
    const cfg = JSON.parse(readFileSync(join(home, ".devd", "config.json"), "utf8"));
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ ...cfg, hq: HQ_SSH }));
    withStore((s) =>
      s.insertSession({
        session_id: SESSION_ENV.DEVD_SESSION_ID,
        name: "eng:MOX-1",
        role: "engineer",
        card_id: "MOX-1",
        project: "devd",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
    return world;
  }

  const verifyOnWorker = (world: HqWorld) =>
    devd(["--card", "A-1", "--check", check], SESSION_ENV, world);

  test("a tell whose sender is the TL session id refuses and shows the id, not the text", async () => {
    const world = setup();
    const id = world.store((s) =>
      s.addMessage({
        kind: "session-tell",
        type: "message",
        from: TL_UUID,
        to: "eng:MOX-1",
        text: "SECRET-TEXT",
      }),
    );
    const res = await verifyOnWorker(world);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("devd inbox");
    expect(res.err).toContain(String(id));
    expect(res.err).not.toContain("SECRET-TEXT");
    expect(checks).toBe(0);
  });

  test("an acked tell, or a tell from another project's TL, lets verify start", async () => {
    const world = setup();
    world.store((s) => {
      s.addMessage({
        kind: "session-tell",
        type: "message",
        from: TL_UUID,
        to: "eng:MOX-1",
        text: "x",
        acked: true,
      });
      s.addMessage({
        kind: "session-tell",
        type: "message",
        from: "tl:other",
        to: "eng:MOX-1",
        text: "y",
      });
    });
    await verifyOnWorker(world);
    expect(checks).toBe(1);
  });
});
