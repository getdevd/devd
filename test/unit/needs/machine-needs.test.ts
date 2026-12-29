/** Machine-level needs: the add and its ask, placement, preflight, and the checks at worker start. */

import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { needsCommand } from "../../../src/cli/needs.ts";
import { draftRecords } from "../../../src/core/card-criteria.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { machineNeedSpecs } from "../../../src/core/needs.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { TOOLS } from "../../../src/sessions/machine.ts";
import {
  fitOf,
  NO_FIT,
  placeEngineer,
  placeEngineerStarting,
} from "../../../src/sessions/place.ts";
import { preflight } from "../../../src/sessions/preflight.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ENG = "11111111-1111-4111-8111-111111111111";
const TL = "22222222-2222-4222-8222-222222222222";

const session = (over: Partial<NewSession>): NewSession => ({
  session_id: ENG,
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: "P",
  machine: "hq",
  runtime: "claude",
  handle: "h",
  cwd: "/w",
  status: "running",
  started_at: 1_000,
  ...over,
});

/** A home with a config of two machines and a store with an Engineer and a TL. */
function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: {
        hq: { slots: 1 },
        w1: { slots: 1, ssh: { host: "h", user: "u", key: "/k" } },
      },
      projects: { P: { repo: "/p" } },
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession(session({}));
  opened.value.insertSession(session({ session_id: TL, name: "tl:P", role: "tl", card_id: null }));
  opened.value.close();
  const read = <T>(f: (s: Store) => T): T => {
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return f(s.value);
    } finally {
      s.value.close();
    }
  };
  const out: string[] = [];
  const run = (argv: string[]) => {
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: {
        HOME: home,
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: ENG,
        DEVD_CARD: "A-1",
      },
      cwd: "/nonexistent",
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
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
    };
    return needsCommand(argv, deps);
  };
  return { home, dbPath, read, run, out };
}

const asksOf = (s: Store) => s.messagesOf(["tl:P"]).filter((m) => m.type === "ask");

test("a sudo machine need is stored and sends one ask that names it and the machines", async () => {
  const r = rig();
  const code = await r.run([
    "add",
    "ocr",
    "--level",
    "machine",
    "--machines",
    "all",
    "--install",
    "sudo apt-get install -y tesseract-ocr",
    "--sudo",
  ]);
  expect(code).toBe(0);
  const row = r.read((s) => s.listMachineNeeds().find((n) => n.name === "ocr"));
  expect(row).toMatchObject({ machines: "all", sudo: true, check_cmd: "command -v ocr" });
  const asks = r.read(asksOf);
  expect(asks).toHaveLength(1);
  expect(asks[0]?.text).toContain("ocr");
  expect(asks[0]?.text).toContain("hq, w1");
});

test("a no-sudo machine need is stored with its list and sends no ask", async () => {
  const r = rig();
  const code = await r.run([
    "add",
    "jq",
    "--level",
    "machine",
    "--machines",
    "w1,w2",
    "--install",
    "cargo install jq",
    "--check",
    "jq --version",
  ]);
  expect(code).toBe(0);
  expect(r.read((s) => s.listMachineNeeds().find((n) => n.name === "jq"))).toMatchObject({
    machines: "w1,w2",
    sudo: false,
    check_cmd: "jq --version",
  });
  expect(r.read(asksOf)).toHaveLength(0);
});

// --- placement ---

const SLOT = { slots: 2, repos: { p: ["/c"] } };
const REACH = new Set(["m1", "m2"]);
const orders: readonly (readonly string[])[] = [
  ["m1", "m2"],
  ["m2", "m1"],
];
const inOrder = (order: readonly string[]) => Object.fromEntries(order.map((a) => [a, SLOT]));

function store(): Store {
  const s = Store.open(join(tempDir(), "d.db"), new FakeClock(1));
  if (!s.ok) throw new Error(s.error.kind);
  return s.value;
}

const place = (order: readonly string[], text: string, s: Store) =>
  placeEngineer({
    machines: inOrder(order),
    project: "p",
    running: [],
    reachable: REACH,
    fit: fitOf(text, draftRecords(text), s),
  });

test("a machine that a criterion's host cannot reach is refused, in both orders", () => {
  const s = store();
  const text =
    "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: m2 | output: ~/p.txt | assert: Live. host: m2; output: ~/p.txt\n";
  for (const order of orders) {
    const placed = place(order, text, s);
    expect(placed.ok ? placed.value.machine : null).toBe("m2");
  }
  const refused = placeEngineer({
    machines: { m1: SLOT },
    project: "p",
    running: [],
    reachable: REACH,
    fit: fitOf(text, draftRecords(text), s),
  });
  expect(refused.ok).toBe(false);
  expect(refused.ok ? "" : refused.error).toContain("m1: cannot reach host m2");
});

test("a machine that lacks a machine need is refused, in both orders; no result is lacking", () => {
  const s = store();
  s.addMachineNeed("ocr", "true", "command -v ocr", "all", false);
  const text = "tools: ocr\n";
  const none = place(["m1", "m2"], text, s);
  expect(none.ok).toBe(false);
  expect(none.ok ? "" : none.error).toStartWith(NO_FIT);
  s.recordMachineCheck("m2", "ocr", true);
  s.recordMachineCheck("m1", "ocr", false);
  for (const order of orders) {
    const placed = place(order, text, s);
    expect(placed.ok ? placed.value.machine : null).toBe("m2");
  }
  // A need the card does not name is not asked of the machine.
  expect(place(["m1"], "no tools line\n", s).ok).toBe(true);
});

test("a stopped machine that was never checked is started for a card that names a need", async () => {
  const s = store();
  s.addMachineNeed("ocr", "true", "command -v ocr", "all", false);
  s.recordMachineCheck("m1", "ocr", false);
  const started: string[] = [];
  const prov: ProviderConfig = {
    kind: "gce",
    project: "x",
    zone: "z",
    instance: "i",
    account: "a",
  };
  const placed = await placeEngineerStarting({
    machines: { m1: SLOT, m2: { ...SLOT, provider: prov } },
    project: "p",
    running: [],
    reachable: new Set(["m1"]),
    fit: fitOf("tools: ocr\n", [], s),
    power: (alias) =>
      alias === "m2" ? { machine: "m2", state: "stopped", changed_at: 0, idle_polls: 0 } : null,
    ensure: async (alias) => {
      started.push(alias);
      return { ok: true, value: undefined };
    },
  });
  expect(started).toEqual(["m2"]);
  expect(placed.ok ? placed.value.machine : placed.error).toBe("m2");
});

// --- preflight ---

const noCodex = (c: string) => (c === "codex" ? null : `/usr/bin/${c}`);

async function toolChecks(home: string, which: (c: string) => string | null) {
  const failures = await preflight(
    join(home, "no-repo"),
    home,
    {
      clock: new FakeClock(0),
      logger: new MemoryLogger(new FakeClock(0)),
      env: { HOME: home },
      which,
      probe: fakeProbe(),
    },
    "engineer",
  );
  return failures.map((f) => f.check).filter((c) => c.startsWith("tool:"));
}

test("a fresh store holds an all-VM row per former tool, and preflight reads the table", async () => {
  const home = tempDir();
  const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
  if (!s.ok) throw new Error(s.error.kind);
  const rows = s.value.listMachineNeeds().filter((n) => n.machines === "all");
  expect(rows.map((n) => n.name).sort()).toEqual([...TOOLS].sort());
  expect(await toolChecks(home, (c) => (c === "gitleaks" ? null : noCodex(c)))).toEqual([
    "tool:gitleaks",
  ]);
  s.value.deleteMachineNeed("gitleaks");
  s.value.close();
  expect(await toolChecks(home, (c) => (c === "gitleaks" ? null : noCodex(c)))).toEqual([]);
  expect(
    readFileSync(join(import.meta.dir, "../../../src/sessions/preflight.ts"), "utf8"),
  ).not.toContain("requiredTools");
});

// --- the needs a worker is sent ---

test("a worker is sent only the needs that apply to its machine", () => {
  const s = store();
  s.addMachineNeed("jq", "install-jq", "check-jq", "all", false);
  s.addMachineNeed("other", "i", "check-other", "w9", false);
  const names = machineNeedSpecs(s, "w1").map((n) => n.name);
  expect(names).toContain("jq");
  expect(names).not.toContain("other");
});
