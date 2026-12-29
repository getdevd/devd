/** `devd resume eng:<id>` never reads the card of another workspace that holds the same id. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { FakeTransport } from "../../helpers/fake-transport.ts";
import { dumpStore } from "../../helpers/store-dump.ts";
import { tempDir } from "../../helpers/tmp.ts";

// These tests run with the card keys on: the preload turns the bare-id compat path on.
beforeAll(() => setBareIdCompat(false));
afterAll(() => setBareIdCompat(true));

const NOW = 1_800_000_000_000;
const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-done", name: "Done", type: "completed" },
];
const CONFIG = {
  claude_model: "claude-opus-5-5",
  machines: { hq: { slots: 4 } },
  connections: {
    personal: {
      kind: "linear",
      workspace: "lower-workspace",
      team: "MOX",
      api_key_env: "K",
      states,
    },
    acmeco: { kind: "linear", workspace: "acme-ai", team: "FRX", api_key_env: "K", states },
  },
  projects: {
    devd: { repo: "/repo/devd", connection: "personal", teams: ["MOX", "AGX"] },
    alpha: { repo: "/repo/alpha", connection: "acmeco", teams: ["FRX", "AGX"] },
  },
};

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const clock = new FakeClock(NOW);
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.upsertTrackerCard({
    connection: "acmeco",
    linear_id: LinearId.parse("AGX-41"),
    title: "The Acmeco card",
    state_id: "s-todo",
    state_name: "Todo",
    url: "https://example.test/AGX-41",
    refreshed_at: 1,
  });
  opened.value.close();
  const personal = new FakeTracker(STATES);
  const acmeco = new FakeTracker(STATES);
  const { factory } = fakeFactory({ personal, acmeco });
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const calls = () => personal.calls.length + acmeco.calls.length;
  const cli = async (args: string[], env: Record<string, string> = {}) => {
    const out: string[] = [];
    const deps: CliDeps = {
      clock,
      env: { HOME: home, K: "key", ...env },
      cwd: "/nonexistent",
      out: (s) => out.push(s),
      err: (s) => out.push(s),
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      transport: new FakeTransport([]),
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
    };
    const code = await main(args, deps);
    return { code, text: out.join("\n") };
  };
  const events = (kind: string) => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return s.value.eventsOfKind(kind);
    } finally {
      s.value.close();
    }
  };
  return { cli, calls, dbPath, events };
}

test("a bare session name of an id two workspaces read is refused with both keys and no write", async () => {
  const w = setup();
  const before = dumpStore(w.dbPath);
  for (const name of ["ver:AGX-41", "eng:AGX-41"]) {
    const res = await w.cli(["resume", name]);
    expect(res.code).not.toBe(0);
    expect(res.text).toContain("lower-workspace_AGX-41");
    expect(res.text).toContain("acme-ai_AGX-41");
  }
  expect(w.calls()).toBe(0);
  expect(dumpStore(w.dbPath)).toEqual(before);
});

test("a session name with a project resolves to that workspace's key", async () => {
  const w = setup();
  const res = await w.cli(["resume", "ver:AGX-41"], { DEVD_PROJECT: "alpha" });
  expect(res.code).not.toBe(0);
  expect(res.text).not.toContain("lower-workspace_AGX-41");
  expect(res.text).toContain("acme-ai_AGX-41");
});
