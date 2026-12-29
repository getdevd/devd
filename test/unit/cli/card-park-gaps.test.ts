/** A TL cannot park a card that lacks a field a spawn needs; the EM, the operator and a complete card are not checked. */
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
  projects: {
    p: { repo: "/repo/p", connection: "c", repos: { a: { path: "/a" }, b: { path: "/b" } } },
  },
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
    { id: "s-back", name: "Backlog" },
    { id: "s-todo", name: "Todo" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  tracker.put("A-1", "Backlog", "bare", "Do it.");
  tracker.put(
    "A-2",
    "Backlog",
    "whole",
    "Repo: a\n\n## Acceptance criteria\n\nC1 | kind: pre-merge | assert: Check it.\n",
  );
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
const park = (id: string) => ["park", id, "--reason", "test"];

test("a TL cannot park a card with a gap, and the refusal names the gaps and the owner need", async () => {
  const devd = setup();
  const r = await devd("tl", ...park("A-1"));
  expect(r.code).not.toBe(0);
  expect(r.text).toContain("no numbered acceptance criteria");
  expect(r.text).toContain("a, b");
  expect(r.text).toContain("devd owner-need add A-1");
  expect((await devd("tl", "unpark", "A-1")).text).toContain("has no park");
});

test("a TL parks a card without gaps; the EM and the operator park a card with gaps", async () => {
  const devd = setup();
  expect((await devd("tl", ...park("A-2"))).code).toBe(0);
  expect((await devd("em", ...park("A-1"))).code).toBe(0);
  expect((await devd(null, ...park("A-1"))).code).toBe(0);
});
