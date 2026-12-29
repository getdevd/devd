import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS\n", usage: USAGE }));

async function run(argv: string[]) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", connections: {}, projects: { p: { repo: home } } }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const s = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!s.ok) throw new Error(s.error.kind);
  s.value.insertSession({
    session_id: "e1",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "e1",
    cwd: "/w",
    status: "running",
    started_at: 1,
    secret_hash: hashSessionSecret("sec"),
  });
  for (const id of ["A-1", "B-1"])
    s.value.upsertTrackerCard({
      connection: "one",
      linear_id: LinearId.parse(id),
      title: "t",
      state_id: "s",
      state_name: "In Progress",
      url: "u",
      refreshed_at: 1,
    });
  s.value.appendEvent("verify.admitted", { card: "A-1", pid: process.pid });
  s.value.close();
  let err = "";
  const deps: CliDeps = {
    clock,
    env: { HOME: home, DEVD_SESSION_ID: "e1", DEVD_SESSION_SECRET: "sec" },
    cwd: checkoutDir(),
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: () => null,
    runner: () => new StubRunner(),
    git: gitRunner,
    tracker: factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    codeHost: () => {
      throw new Error("these tests never ship");
    },
    readStdin: async () => "",
  };
  const code = await main(argv, deps);
  const store = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const row = store.value.getSession("e1");
  store.value.close();
  return { code, err, row };
}

test("a free-text wait that names another card asks the lead and waits on the reply", async () => {
  const r = await run(["waiting", "waits on B-1 fix", "--minutes", "30"]);
  expect(r.code).toBe(0);
  expect(r.row?.wait_until).toMatch(/^reply:\d+$/);
});

test("a wait on another card with --until dependency is accepted", async () => {
  const r = await run(["waiting", "waits on B-1 fix", "--until", "dependency:B-1"]);
  expect(r.code).toBe(0);
  expect(r.row?.wait_until).toBe("dependency:B-1");
});

test("a text with no other card is accepted with a typed condition", async () => {
  for (const text of ["UTF-8 fix on staging", "staging deploy", "my own A-1 build"]) {
    const r = await run(["waiting", text, "--until", "command:verify", "--minutes", "30"]);
    expect(r.code).toBe(0);
    expect(r.row?.wait_reason).toBe(text);
  }
});
