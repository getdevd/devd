import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS\n", usage: USAGE }));
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const T0 = 1_800_000_000_000;

class Pane extends StubRunner {
  override async pane() {
    return ok("prompt\n");
  }
}

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "m",
      connections: {},
      projects: { p: { repo: join(home, "project") } },
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const dir = checkoutDir();
  const clock = new FakeClock(T0);
  const runner = new Pane();
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...env },
      cwd: dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      runner: () => runner,
      git: gitRunner,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      codeHost: () => {
        throw new Error("these tests never ship");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  function withStore<R>(f: (s: Store) => R): R {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return f(s.value);
    } finally {
      s.value.close();
    }
  }
  const session = (id: string, name: string, role: "engineer" | "tl" | "em") =>
    withStore((s) => {
      s.insertSession({
        session_id: id,
        name,
        role,
        card_id: role === "engineer" ? "A-1" : null,
        project: "p",
        machine: "hq",
        runtime: "fake",
        handle: id,
        cwd: "/w",
        status: "running",
        started_at: 1,
        secret_hash: hashSessionSecret("sec"),
      });
      runner.status_.set(id, "running");
    });
  session("e1", "eng:A-1", "engineer");
  session("t1", "tl:p", "tl");
  const env = (id: string) => ({ DEVD_SESSION_ID: id, DEVD_SESSION_SECRET: "sec" });
  const row = () => withStore((s) => s.getSession("e1"));
  const messages = () =>
    withStore((s) => [1, 2, 3, 4, 5].map((i) => s.getMessage(i)).filter((m) => m !== null));
  return { cli, row, env, messages, clock };
}

describe("devd waiting", () => {
  test("stores the reason, the start and the condition, with no duration and no message", async () => {
    const t = setup();
    const res = await t.cli(["waiting", "host load", "--until", "need:1"], t.env("e1"));
    expect(res.code).toBe(0);
    expect(t.row()).toMatchObject({
      wait_reason: "host load",
      wait_started_at: T0,
      wait_until: "need:1",
    });
    expect(t.row()?.wait_minutes ?? null).toBeNull();
    expect(t.messages()).toEqual([]);
  });

  test("stores at most 240 minutes", async () => {
    const t = setup();
    expect(
      (await t.cli(["waiting", "x", "--until", "need:1", "--minutes", "1000"], t.env("e1"))).code,
    ).toBe(0);
    expect(t.row()).toMatchObject({ wait_minutes: 240 });
    expect(
      (await t.cli(["waiting", "x", "--until", "need:1", "--minutes", "5"], t.env("e1"))).code,
    ).toBe(0);
    expect(t.row()).toMatchObject({ wait_minutes: 5, wait_total_minutes: 245 });
  });

  test("a caller that is not an Engineer session exits 1 and stores nothing", async () => {
    const t = setup();
    for (const env of [t.env("t1"), {}]) {
      const res = await t.cli(["waiting", "x", "--until", "need:1"], env);
      expect(res.code).toBe(1);
    }
    expect(t.row()).toMatchObject({ wait_reason: null, wait_minutes: null });
    expect(t.messages()).toEqual([]);
  });

  test("devd sessions and devd pane show the reason and the time left", async () => {
    const t = setup();
    await t.cli(["waiting", "host load", "--until", "need:1", "--minutes", "30"], t.env("e1"));
    t.clock.advance(10 * 60_000);
    const sessions = await t.cli(["sessions", "--cached"]);
    expect(sessions.out).toContain("host load");
    expect(sessions.out).toContain("20m left");
    const json = await t.cli(["sessions", "--cached", "--json"]);
    expect(JSON.parse(json.out).sessions[0].wait).toEqual({
      reason: "host load",
      minutes_left: 20,
    });
    const pane = await t.cli(["pane", "eng:A-1"]);
    expect(pane.out).toContain("host load");
    expect(pane.out).toContain("20m left");
  });
});
