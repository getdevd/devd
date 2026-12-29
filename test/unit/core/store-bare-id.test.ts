import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import type { StoreConfig } from "../../../src/core/store.ts";
import { Store } from "../../../src/core/store.ts";

const EM = "00000000-0000-4000-8000-0000000000e1";
const linear = (team: string): NonNullable<StoreConfig["connections"]>[string] => ({
  kind: "linear",
  workspace: "w",
  team,
});

function verdict(config: StoreConfig | undefined, text: string): string {
  const opened = Store.openAt(":memory:", config, new FakeClock());
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: EM,
    name: "em",
    role: "em",
    card_id: null,
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: EM,
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  const res = store.pushToOwner({
    kind: "session-tell",
    type: "message",
    from: EM,
    text,
  });
  return res.ok ? "sent" : res.reason;
}

const DEV: StoreConfig = { connections: { c: linear("DEV") } };
const APP: StoreConfig = {
  connections: { f: { kind: "file" } },
  projects: { p: { connection: "f", teams: ["APP"] } },
};

describe("the bare id rule uses the configured keys", () => {
  test("C1: a configured Linear team key", () => {
    expect(verdict(DEV, "BLOCKED\nDEV-12")).toBe("bare-id");
  });
  test("C2: an unconfigured key and a lookalike are not ids", () => {
    expect(verdict(DEV, "BLOCKED\nMOX-1234")).toBe("sent");
    expect(verdict(DEV, "BLOCKED\nSHA-256 check")).toBe("sent");
  });
  test("C3: the teams of a file project", () => {
    expect(verdict(APP, "BLOCKED\nAPP-3")).toBe("bare-id");
  });
  test("C4: an id with words, and no config", () => {
    expect(verdict(DEV, "BLOCKED\nDEV-12 login test fails on a timeout")).toBe("sent");
    expect(verdict(undefined, "BLOCKED\nDEV-12")).toBe("sent");
  });
});
