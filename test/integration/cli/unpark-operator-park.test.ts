/** An EM session lifts an operator park; a TL or Engineer session does not; a TL park keeps its rule. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { FakeTransport } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const CONFIG = {
  claude_model: "claude-opus-5-5",
  machines: { hq: { slots: 4 } },
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p: { repo: "/repo/p", connection: "c" } },
};

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const roles: [string, "em" | "tl" | "engineer"][] = [
    ["em", "em"],
    ["tl", "tl"],
    ["eng", "engineer"],
  ];
  for (const [name, r] of roles)
    opened.value.insertSession({
      session_id: `id-${name}`,
      name,
      role: r,
      card_id: r === "engineer" ? "A-900" : null,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: NOW - 600_000,
    });
  opened.value.close();
  const tracker = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  const { factory } = fakeFactory({ c: tracker });
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  return async (who: string | null, ...args: string[]) => {
    const out: string[] = [];
    const deps: CliDeps = {
      clock,
      env: { HOME: home, K: "key", ...(who === null ? {} : { DEVD_SESSION_ID: `id-${who}` }) },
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
    const code = await main(["card", ...args, "--project", "p"], deps);
    return { code, text: out.join("\n") };
  };
}
const park = (id: string) => ["park", id, "--reason", "r"];
const unpark = (id: string) => ["unpark", id];

test("an EM session lifts an operator park, and the park is gone", async () => {
  const devd = setup();
  expect((await devd(null, ...park("A-1"))).code).toBe(0);
  const lifted = await devd("em", ...unpark("A-1"));
  expect([lifted.code, lifted.text]).toEqual([0, expect.stringContaining("unparked A-1")]);
  const again = await devd(null, ...unpark("A-1"));
  expect(again.code).not.toBe(0);
  expect(again.text).toContain("has no park in project");
});

test("a TL session and an Engineer session cannot lift an operator park", async () => {
  const devd = setup();
  await devd(null, ...park("A-2"));
  for (const who of ["tl", "eng"]) {
    const r = await devd(who, ...unpark("A-2"));
    expect(r.code).not.toBe(0);
  }
  expect((await devd("tl", ...unpark("A-2"))).text).toContain("only the operator lifts it");
  expect((await devd(null, ...unpark("A-2"))).text).toContain("unparked A-2");
});

test("a park set by a TL keeps its rule", async () => {
  const devd = setup();
  await devd("tl", ...park("A-3"));
  await devd("tl", ...park("A-4"));
  expect((await devd("em", ...unpark("A-3"))).code).toBe(0);
  expect((await devd("eng", ...unpark("A-4"))).code).not.toBe(0);
  expect((await devd("tl", ...unpark("A-4"))).code).toBe(0);
});
