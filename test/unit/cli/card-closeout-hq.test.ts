import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran, SequencedTransport } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const KEY = "sentinel-closeout-key";
const CONNECTIONS = {
  c: {
    kind: "linear",
    workspace: "w",
    team: "A",
    api_key_env: "DEVD_TEST_LINEAR_KEY",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  },
};
const PROJECTS = { p: { repo: "/r", connection: "c" } };
const HQ_SSH = { host: "hq.net", user: "dev", key: "/keys/id" };
const TEXT = "What: a. Why: b. How: c. Next: d.";

function setup(config: Record<string, unknown>, env: Record<string, string>) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put("A-1", "Done");
  const { factory, built } = fakeFactory({ c: fake });
  const transport = new SequencedTransport([ran(0, "commented on A-1\n")]);
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, ...env },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no runner");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      transport,
    };
    return { code: await main(argv, deps), out, err };
  }
  const land = () => {
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.appendEvent("card.landed", { card: "w_A-1", connection: "c" });
    opened.value.close();
  };
  const closeoutTexts = () => {
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return opened.value.eventsOfKind("card.closeout").map((e) => e.data.text);
    } finally {
      opened.value.close();
    }
  };
  return { home, fake, built, transport, cli, land, closeoutTexts };
}

describe("devd card comment --closeout", () => {
  test("an Engineer session without a key has HQ post it, and sends no key", async () => {
    const w = setup(
      { connections: CONNECTIONS, projects: PROJECTS, hq: HQ_SSH },
      {
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: "sess-1",
        DEVD_ROLE: "engineer",
        DEVD_CARD: "w_A-1",
      },
    );
    const res = await w.cli(["card", "comment", "A-1", TEXT, "--closeout", "--project", "p"]);
    expect(res).toEqual({ code: 0, out: "commented on A-1\n", err: "" });
    expect(w.built).toEqual([]);
    expect(w.fake.calls).toEqual([]);
    const [call] = w.transport.calls;
    expect(call?.machine).toBe("hq");
    const argv = call?.argv ?? [];
    expect(argv.slice(argv.indexOf("devd"))).toEqual([
      "devd",
      "card",
      "comment",
      "A-1",
      TEXT,
      "--closeout",
      "--project",
      "p",
    ]);
    expect(argv.some((a) => a.includes("DEVD_TEST_LINEAR_KEY"))).toBe(false);
  });

  test("on HQ it reads the key from linear.key_file and posts once", async () => {
    const keyFile = join(tempDir(), "linear.key");
    writeFileSync(keyFile, `${KEY}\n`);
    const w = setup(
      {
        connections: CONNECTIONS,
        projects: PROJECTS,
        linear: { key_file: keyFile },
      },
      {
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: "sess-1",
        DEVD_ROLE: "engineer",
        DEVD_CARD: "w_A-1",
      },
    );
    const session = Store.open(join(w.home, ".devd", "devd.db"), new FakeClock(1_000));
    if (!session.ok) throw new Error(session.error.kind);
    session.value.insertSession({
      session_id: "sess-1",
      name: "eng:A-1",
      role: "engineer",
      card_id: "w_A-1",
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "sess-1",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
    session.value.close();
    w.land();
    const first = await w.cli(["card", "comment", "A-1", TEXT, "--closeout"]);
    expect(first.code).toBe(0);
    expect(w.built.map((b) => b.apiKey)).toEqual([KEY]);
    expect(w.fake.comments).toEqual([{ id: "A-1", body: TEXT }]);
    expect(w.closeoutTexts()).toEqual([TEXT]);
    const second = await w.cli(["card", "comment", "A-1", TEXT, "--closeout"]);
    expect(second.out).toContain("already has a closeout");
    expect(w.fake.comments).toHaveLength(1);
    expect(first.out + first.err + second.out + second.err).not.toContain(KEY);
    expect(w.transport.calls).toEqual([]);
  });

  test("an unreadable key file is one error and no tracker call", async () => {
    const w = setup(
      {
        connections: CONNECTIONS,
        projects: PROJECTS,
        linear: { key_file: join(tempDir(), "absent.key") },
      },
      {},
    );
    w.land();
    const res = await w.cli(["card", "comment", "A-1", TEXT, "--closeout"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("linear.key_file");
    expect(res.err.trimEnd().split("\n")).toHaveLength(1);
    expect(w.built).toEqual([]);
    expect(w.fake.calls).toEqual([]);
  });
  test("a key in the environment cannot stand in for a missing key file", async () => {
    const w = setup(
      {
        connections: CONNECTIONS,
        projects: PROJECTS,
        linear: { key_file: join(tempDir(), "absent.key") },
      },
      { DEVD_TEST_LINEAR_KEY: "sentinel-env-key" },
    );
    w.land();
    const res = await w.cli(["card", "comment", "A-1", TEXT, "--closeout"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("linear.key_file");
    expect(w.built).toEqual([]);
    expect(w.fake.calls).toEqual([]);
  });
});
