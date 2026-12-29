/** A card command resolves a bare id of a team key two workspaces read to one key, or refuses. */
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
  const run = async (args: string[], env: Record<string, string> = {}) => {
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
  const cli = (args: string[], env: Record<string, string> = {}) => run(["card", ...args], env);
  const events = (kind: string) => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return s.value.eventsOfKind(kind);
    } finally {
      s.value.close();
    }
  };
  return { cli, main: run, calls, dbPath, events };
}

test("a bare id two workspaces read is refused with both keys, and nothing is called or written", async () => {
  const w = setup();
  const before = dumpStore(w.dbPath);
  const res = await w.cli(["unpark", "AGX-41"]);
  expect(res.code).not.toBe(0);
  expect(res.text).toContain("lower-workspace_AGX-41");
  expect(res.text).toContain("acme-ai_AGX-41");
  expect(res.text).toContain("The Acmeco card");
  expect(res.text).toContain("(no title)");
  expect(w.calls()).toBe(0);
  expect(dumpStore(w.dbPath)).toEqual(before);
});

test("--project picks the namespace, and the event holds the key", async () => {
  const w = setup();
  const parked = await w.cli(["park", "AGX-41", "--project", "alpha", "--reason", "r"]);
  expect(parked.code).toBe(0);
  const res = await w.cli(["unpark", "AGX-41", "--project", "alpha"]);
  expect(res.code).toBe(0);
  expect(w.events("card.unparked").map((e) => e.data.card)).toEqual(["acme-ai_AGX-41"]);
});

test("a key with a project of another workspace is refused with no call and no write", async () => {
  const w = setup();
  const before = dumpStore(w.dbPath);
  const res = await w.cli(["unpark", "acme-ai_AGX-41", "--project", "devd"]);
  expect(res.code).not.toBe(0);
  expect(w.calls()).toBe(0);
  expect(dumpStore(w.dbPath)).toEqual(before);
});

test("a card of the unresolved namespace is refused before any call or write", async () => {
  const w = setup();
  const before = dumpStore(w.dbPath);
  for (const args of [
    ["park", "unresolved_AGX-7", "--project", "devd", "--reason", "r"],
    ["unpark", "unresolved_AGX-7", "--project", "devd"],
  ]) {
    const res = await w.cli(args);
    expect(res.code).not.toBe(0);
  }
  expect(w.calls()).toBe(0);
  expect(dumpStore(w.dbPath)).toEqual(before);
});

test("a gate command refuses a key of another workspace, or an unresolved one, before any write", async () => {
  const w = setup();
  const before = dumpStore(w.dbPath);
  for (const args of [
    ["handoff", "--card", "unresolved_AGX-7", "--project", "devd"],
    ["review", "--card", "acme-ai_AGX-41", "--project", "devd"],
  ]) {
    const res = await w.main(args);
    expect(res.code).not.toBe(0);
  }
  expect(w.calls()).toBe(0);
  expect(dumpStore(w.dbPath)).toEqual(before);
});

test("block names a second card of another workspace: refused with no tracker call", async () => {
  const w = setup();
  const before = dumpStore(w.dbPath);
  const res = await w.cli([
    "block",
    "lower-workspace_AGX-41",
    "--blocks",
    "acme-ai_AGX-41",
    "--project",
    "devd",
  ]);
  expect(res.code).not.toBe(0);
  expect(w.calls()).toBe(0);
  expect(dumpStore(w.dbPath)).toEqual(before);
});
