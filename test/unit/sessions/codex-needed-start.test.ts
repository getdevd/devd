/** A start records a broken Codex only when the config uses Codex. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { refuseOnPreflight } from "../../../src/cli/spawn.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import type { VersionProbe } from "../../../src/sessions/machine.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_800_000_000_000);
const GOOD: VersionProbe = { exitCode: 0, output: "tool 1.2.3" };
const BAD: VersionProbe = { exitCode: 1, output: "" };

/** A start with no project repo on a host whose codex answers `codex`; returns the refusal and the store. */
async function start(config: Record<string, unknown>, codex: VersionProbe, host = "hq") {
  const home = tempDir();
  writeFileSync(join(home, "config.json"), JSON.stringify(config));
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const env = { PATH: "/fake/bin", DEVD_HOME: home, HOME: home };
  const deps: CliDeps = {
    ...depsFor(
      { home, clock: new FakeClock(1) },
      () => {},
      () => {},
    ),
    env,
    which: () => "/fake/bin/tool",
    probe: {
      ...fakeProbe(),
      toolVersion: async (tool) => (tool === "codex" ? codex : GOOD),
    },
  };
  const refusal = await refuseOnPreflight(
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
  return { refusal, store };
}

const NONE = {};
const MACHINES = { machines: { w1: { host: "w1.example" } } };
const REVIEWER = { reviewers: { default: [{ tool: "codex" }] } };
const RUNNER = { engineer_runners: { codex: { home: "/fake/codex" } } };

describe("a broken Codex on a start", () => {
  const unused: [string, Record<string, unknown>][] = [
    ["no Codex use", NONE],
    ["machines and no Codex use", MACHINES],
  ];
  for (const [name, config] of unused) {
    test(`with ${name} it records no event and no need, and returns no Codex failure`, async () => {
      const { refusal, store } = await start(config, BAD);
      expect(refusal ?? "").not.toContain("codex");
      expect(store.eventsOfKind("machine.tool-broken")).toHaveLength(0);
      expect(unmetOwnerNeeds(store)).toHaveLength(0);
    });
  }

  test("with a Codex first reviewer it records both and refuses", async () => {
    const { refusal, store } = await start(REVIEWER, BAD);
    expect(refusal).toContain("tool:codex");
    expect(store.eventsOfKind("machine.tool-broken")).toHaveLength(1);
    expect(unmetOwnerNeeds(store)).toHaveLength(1);
  });

  test("with engineer_runners.codex set it records both, and a start of a Claude Engineer is not refused for it", async () => {
    const { refusal, store } = await start(RUNNER, BAD);
    expect(refusal ?? "").not.toContain("tool:codex");
    expect(store.eventsOfKind("machine.tool-broken")).toHaveLength(1);
    expect(unmetOwnerNeeds(store)).toHaveLength(1);
  });

  test("an open need closes when Codex passes again", async () => {
    const first = await start(REVIEWER, BAD);
    const needs = unmetOwnerNeeds(first.store);
    expect(needs).toHaveLength(1);
    // The same store, now with a Codex that works and a config that no longer uses it.
    const home = tempDir();
    writeFileSync(join(home, "config.json"), "{}");
    const deps: CliDeps = {
      ...depsFor(
        { home, clock: new FakeClock(1) },
        () => {},
        () => {},
      ),
      env: { PATH: "/fake/bin", DEVD_HOME: home, HOME: home },
      which: () => "/fake/bin/tool",
      probe: { ...fakeProbe(), toolVersion: async () => GOOD },
    };
    await refuseOnPreflight(
      null,
      "operator",
      new MemoryLogger(clock),
      deps,
      undefined,
      1,
      [],
      undefined,
      first.store,
      "hq",
    );
    expect(unmetOwnerNeeds(first.store)).toHaveLength(0);
  });
});
