/** A tool that hangs or answers wrongly is broken, and a broken tool refuses a start once. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { refuseOnPreflight } from "../../../src/cli/spawn.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { type MachineDeps, toolReport, type VersionProbe } from "../../../src/sessions/machine.ts";
import { toolFailures } from "../../../src/sessions/preflight.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_800_000_000_000);
type Name = "git" | "gh" | "codex" | "shellcheck" | "gitleaks";
const NAMES: readonly Name[] = ["git", "gh", "codex", "shellcheck", "gitleaks"];
const GOOD: VersionProbe = { exitCode: 0, output: "codex-cli 0.159.2" };
const HUNG: VersionProbe = { exitCode: null, output: "codex --version timed out" };

/** A fake host: each tool answers `--version` with the probe set for it. The real hang is proved by the real run script. */
function world(over: Partial<Record<Name | "claude", VersionProbe>> = {}) {
  const home = tempDir();
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ reviewers: { default: [{ tool: "codex" }] } }),
  );
  const answers = new Map<string, VersionProbe>(NAMES.map((n) => [n, over[n] ?? GOOD]));
  if (over.claude !== undefined) answers.set("claude", over.claude);
  const put = (name: string, answer: VersionProbe) => answers.set(name, answer);
  const machine: MachineDeps = {
    clock,
    logger: new MemoryLogger(clock),
    env: { PATH: "/fake/bin", DEVD_HOME: home, HOME: home },
    which: () => "/fake/bin/tool",
    probe: {
      ...fakeProbe(),
      toolVersion: async (tool) => answers.get(tool) ?? { exitCode: 127, output: "not found" },
    },
  };
  return { home, put, machine };
}

test("a codex that hangs past the probe limit is broken, and toolFailures names the timeout", async () => {
  const w = world({ codex: HUNG });
  const { tools, broken } = await toolReport(w.machine, false);
  expect(tools.codex).toBe("broken");
  const [failure] = toolFailures(tools, ["codex"], broken);
  expect(failure?.check).toBe("tool:codex");
  expect(failure?.detail).toContain("timed out");
});

test("a claude that is not a working CLI and fails its version probe is broken", async () => {
  const w = world();
  w.put("claude", { exitCode: 2, output: "" });
  const machine: MachineDeps = {
    ...w.machine,
    probe: { ...w.machine.probe, claudeInstalled: async () => false },
  };
  const { tools, broken } = await toolReport(machine);
  expect(tools.claude).toBe("broken");
  expect(broken.claude).toContain("claude --version");
});

test("a tool that exits non-zero or prints no version is broken; a version line is found", async () => {
  const w = world({ gh: { exitCode: 1, output: "" }, git: { exitCode: 0, output: "hello" } });
  const { tools } = await toolReport(w.machine, false);
  expect(tools.gh).toBe("broken");
  expect(tools.git).toBe("broken");
  expect(tools.codex).toBe("found");
  expect(tools.shellcheck).toBe("found");
});

function refusal(w: ReturnType<typeof world>, store?: Store, host?: string) {
  const deps: CliDeps = {
    ...depsFor(
      { home: w.home, clock: new FakeClock(1) },
      () => {},
      () => {},
    ),
    env: w.machine.env,
    which: w.machine.which,
    probe: w.machine.probe,
  };
  return refuseOnPreflight(
    null,
    "operator",
    new MemoryLogger(clock),
    deps,
    undefined,
    1,
    [],
    undefined,
    store,
    host,
  );
}

test("a start with no project repo is refused for a broken tool", async () => {
  const w = world({ codex: { exitCode: 1, output: "" } });
  expect(await refusal(w)).toContain("tool:codex");
});

test("a broken tool records one event and one need; a fixed tool closes that need", async () => {
  const w = world({ codex: { exitCode: 1, output: "" } });
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  expect(await refusal(w, store, "worker-1")).toContain("tool:codex");
  expect(await refusal(w, store, "worker-1")).toContain("tool:codex");
  const events = store.eventsOfKind("machine.tool-broken");
  expect(events).toHaveLength(1);
  expect(events[0]?.data.tool).toBe("codex");
  expect(events[0]?.data.host).toBe("worker-1");
  const needs = unmetOwnerNeeds(store);
  expect(needs).toHaveLength(1);
  expect(needs[0]?.what).toContain("codex");
  expect(needs[0]?.what).toContain("worker-1");
  const id = needs[0]?.id;
  w.put("codex", GOOD);
  expect(await refusal(w, store, "worker-1")).not.toContain("tool:codex");
  expect(unmetOwnerNeeds(store)).toHaveLength(0);
  expect(store.eventsOfKind("machine.tool-broken")).toHaveLength(1);
  expect(store.eventsOfKind("owner_need.closed").map((e) => e.data.need)).toEqual([id]);
});
