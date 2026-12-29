import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

function setup(
  o: { releaseCard: boolean; version: string } = { releaseCard: true, version: "9.9.9" },
) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 }, w1: { slots: 2, ssh: { host: "h", user: "u", key: "/k" } } },
      projects: { o: { repo: "/r/other" }, p: { repo: "/r/devd" } },
      tick: { release_project: "p", matrix: true },
    }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  if (o.releaseCard) {
    store.upsertCard({
      card_id: CardId.parse("R-1"),
      repo: "/r/devd",
      card_class: null,
      spawn_time: null,
      merge_time: 100,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    });
    store.saveCardText({
      card_id: LinearId.parse("R-1"),
      connection: "c",
      title: `Release ${o.version}`,
      description: "",
      saved_at: 1,
    });
  }
  store.appendEvent("machine.sync", {
    version: o.version,
    attempt: null,
    results: [{ machine: "w1", result: `ok ${o.version}` }],
  });
  store.close();
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const tick = (version: string) => {
    const deps: CliDeps = {
      clock,
      env: { HOME: home },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      version,
      tick: {
        seams: {
          scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
          spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        },
      },
    };
    return main(["tick"], deps);
  };
  return { runner, tick, home, clock };
}

test("the tick launches the matrix once when HQ and the machines hold the release", async () => {
  const t = setup();
  await t.tick("9.9.9");
  expect(t.runner.detached).toHaveLength(1);
  expect(t.runner.detached[0]?.slice(0, 3)).toEqual(["matrix", "run", "9.9.9"]);
  expect(t.runner.detached[0]?.[3]).toBe("--attempt");
  await t.tick("9.9.9");
  expect(t.runner.detached).toHaveLength(1);
});

test("the tick launches no matrix while HQ is on an older version", async () => {
  const t = setup();
  await t.tick("9.9.8");
  expect(t.runner.detached.filter((a) => a[0] === "matrix")).toHaveLength(0);
});

test("with no merged release card the tick makes one matrix attempt for the version HQ and every running machine hold", async () => {
  const t = setup({ releaseCard: false, version: "1.2.4" });
  for (let pass = 0; pass < 3; pass++) await t.tick("1.2.4");
  const opened = Store.open(join(t.home, ".devd", "devd.db"), t.clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const attempts = opened.value.eventsOfKind("tick.matrix-attempt").map((e) => e.data.version);
  opened.value.close();
  expect(attempts).toEqual(["1.2.4"]);
  expect(t.runner.detached.map((a) => a.slice(0, 3))).toEqual([["matrix", "run", "1.2.4"]]);
});
