import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { type SessionSpec, sessionEnv } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HQ = "hq";
const PORT_RANGE = 100;

function open(dir = tempDir(), clock = new FakeClock(1_000)): Store {
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  // A base without the allocation fails here by assertion, not by a missing method.
  expect(typeof opened.value.portBaseOf).toBe("function");
  return opened.value;
}

function row(card: string, status: "running" | "gone" = "running"): NewSession {
  return {
    session_id: `s-${card}`,
    name: `eng:${card}`,
    role: "engineer",
    card_id: card,
    project: "p1",
    machine: HQ,
    runtime: "claude",
    handle: `h-${card}`,
    cwd: `/w/${card}`,
    status,
    started_at: 1_000,
  };
}

function specOf(card: string, portBase: number | undefined): SessionSpec {
  return {
    target: { role: "engineer", card: LinearId.parse(card) },
    cwd: "/w",
    rolePromptFile: "/r",
    firstMessage: "go",
    portBase,
    env: { HOME: "/home/u", PATH: "/usr/bin" },
    tools: { mcpServers: {}, allowedTools: [] },
  };
}

const overlap = (a: number, b: number) => Math.abs(a - b) < PORT_RANGE;

test("two sessions on one machine get ranges that do not overlap", () => {
  const store = open();
  const a = store.portBaseOf("MOX-1", HQ, 1_000);
  store.insertSession(row("MOX-1"));
  const b = store.portBaseOf("MOX-2", HQ, 1_000);
  const envA = sessionEnv(specOf("MOX-1", a), "s1");
  const envB = sessionEnv(specOf("MOX-2", b), "s2");
  expect(envA.DEVD_PORT_BASE).toBe(String(a));
  expect(envB.DEVD_PORT_BASE).toBe(String(b));
  expect(overlap(a, b)).toBe(false);
});

test("the range and the compose name are the same at start and at resume", () => {
  const store = open();
  const start = sessionEnv(specOf("MOX-1", store.portBaseOf("MOX-1", HQ, 1_000)), "s1");
  store.insertSession(row("MOX-1"));
  store.portBaseOf("MOX-2", HQ, 2_000);
  const resume = sessionEnv(specOf("MOX-1", store.portBaseOf("MOX-1", HQ, 9_000_000)), "s1");
  expect(resume.DEVD_PORT_BASE).toBe(start.DEVD_PORT_BASE ?? "missing");
  expect(resume.COMPOSE_PROJECT_NAME).toBe(start.COMPOSE_PROJECT_NAME ?? "missing");
});

test("the compose names of two cards differ and hold only lower-case letters, digits and hyphens", () => {
  const one = sessionEnv(specOf("MOX-1", 20000), "s1").COMPOSE_PROJECT_NAME;
  const two = sessionEnv(specOf("MOX-2", 20100), "s2").COMPOSE_PROJECT_NAME;
  expect(one).toBe("mox-1");
  expect(one).not.toBe(two);
  for (const name of [one, two]) expect(name).toMatch(/^[a-z0-9-]+$/);
});

test("a third session overlaps no range of the session that still runs", () => {
  const store = open();
  const late = 20 * 60 * 1000;
  const first = store.portBaseOf("MOX-1", HQ, 1_000);
  store.insertSession(row("MOX-1"));
  const second = store.portBaseOf("MOX-2", HQ, 1_000);
  store.insertSession(row("MOX-2"));
  store.recordSessionExit("s-MOX-1", null, "test");
  const third = store.portBaseOf("MOX-3", HQ, late);
  expect(overlap(third, second)).toBe(false);
  expect(third).toBe(first);
});

test("two starters that share the stored state get ranges that do not overlap", () => {
  const dir = tempDir();
  const starterA = open(dir);
  const starterB = open(dir);
  const a = starterA.portBaseOf("MOX-1", HQ, 1_000);
  const b = starterB.portBaseOf("MOX-2", HQ, 1_000);
  expect(overlap(a, b)).toBe(false);
});
