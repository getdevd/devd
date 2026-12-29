import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { proofCommand } from "../../../src/cli/proof-record.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { childEnv } from "../../helpers/env.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const KEY = "lower-workspace_AGX-4";
const SID = "00000000-0000-4000-8000-0000000000a1";

/** A scratch home with one Engineer session of KEY; `record` runs `proof record --card <card>`. */
function setup() {
  const home = tempDir();
  const devd = join(home, ".devd");
  mkdirSync(devd);
  const repo = join(home, "repo");
  mkdirSync(repo);
  writeFileSync(
    join(devd, "config.json"),
    JSON.stringify({ claude_model: "m", projects: { p: { repo } } }),
  );
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(devd, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.insertSession({
    session_id: SID,
    name: `eng:${KEY}`,
    role: "engineer",
    card_id: KEY,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: `devd-session-${SID}`,
    cwd: repo,
    status: "running",
    started_at: 1_000,
    secret_hash: hashSessionSecret("sec"),
  });
  const errs: string[] = [];
  const deps: CliDeps = {
    env: childEnv(home, {
      DEVD_SESSION_ID: SID,
      DEVD_SESSION_SECRET: "sec",
      DEVD_ROLE: "engineer",
      DEVD_PROJECT: "p",
    }),
    cwd: repo,
    clock,
    out: () => {},
    err: (s) => errs.push(s),
    exec: async () => {
      throw new Error("unexpected exec");
    },
    which: () => null,
    tracker: fakeFactory({}).factory,
    reviewer: () => {
      throw new Error("unexpected reviewer");
    },
    runner: () => new StubRunner(),
    codeHost: () => {
      throw new Error("unexpected code host");
    },
    git: () => async () => ok({ exitCode: 0, stdout: `${"c".repeat(40)}\n`, stderr: "" }),
    verifyResults: storedVerifyResults,
    readStdin: async () => "",
  };
  const record = async (card: string) => {
    errs.length = 0;
    const code = await proofCommand(
      [
        "record",
        "--card",
        card,
        "--criterion",
        "1",
        "--verdict",
        "PASS",
        "--evidence",
        "by hand",
        "--command",
        "cmd",
        "--output",
        "out",
      ],
      deps,
    );
    return { code, err: errs.join("") };
  };
  return { store, record };
}

test("the stored key is accepted and one proof is stored for the key", async () => {
  const { store, record } = setup();
  expect((await record(KEY)).code).toBe(0);
  expect(store.cardProofs(KEY).length).toBe(1);
});

test("the bare tracker id is accepted and the proof names the stored key", async () => {
  const { store, record } = setup();
  expect((await record("AGX-4")).code).toBe(0);
  expect(store.cardProofs(KEY).length).toBe(1);
  expect(store.cardProofs("AGX-4").length).toBe(0);
});

test("another card, a key of another card and a key of another workspace are refused", async () => {
  const { store, record } = setup();
  for (const card of ["AGX-5", "lower-workspace_AGX-5", "other-ws_AGX-4"]) {
    const res = await record(card);
    expect(res.code).toBe(2);
    expect(res.err).toContain(`this session blocks only its own card ${KEY}`);
  }
  expect(store.cardProofs(KEY).length).toBe(0);
  expect(store.cardProofs("AGX-5").length).toBe(0);
});

test("a value that is neither form is refused by the flag", async () => {
  const { store, record } = setup();
  const res = await record("agx-4");
  expect(res.code).toBe(2);
  expect(res.err).toContain("a card is TEAM-123 or <workspace>_TEAM-123");
  expect(store.cardProofs(KEY).length).toBe(0);
});
