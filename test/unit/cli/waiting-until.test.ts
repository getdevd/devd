import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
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

async function run(argv: string[], seed?: (s: Store) => void) {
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
  seed?.(s.value);
  s.value.close();
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock,
    env: { HOME: home, DEVD_SESSION_ID: "e1", DEVD_SESSION_SECRET: "sec" },
    cwd: checkoutDir(),
    out: (t) => {
      out += t;
    },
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
  const stops = store.value.eventsOfKind("tick.wait-stop").length;
  store.value.close();
  return { code, out, err, row, stops };
}

const openVerify = (s: Store) => {
  s.appendEvent("verify.admitted", { card: "A-1", pid: process.pid });
};

const started = (command: string, pid: number | null) => (s: Store) => {
  s.appendEvent("command.started", {
    session: "e1",
    card: "A-1",
    command,
    pid,
    host: hostname(),
  });
};

const FORMS = [
  "command:<name>",
  "dependency:<card>",
  "deploy:<env>@<commit>",
  "reply:<ask id>",
  "need:<need id>",
];

test("a wait with no --until asks the lead and waits on the reply", async () => {
  const r = await run(["waiting", "x"]);
  expect(r.code).toBe(0);
  expect(r.row?.wait_until).toMatch(/^reply:\d+$/);
  expect(r.row?.wait_reason).toBe("x");
});

test("the older text conditions are refused with the five forms, and store nothing", async () => {
  for (const until of [
    "soon",
    "machine-synced",
    "load-ok",
    "card-landed:B-2",
    "card-done:B-2",
    "verify-ended:A-1",
  ]) {
    const r = await run(["waiting", "x", "--until", until]);
    expect(r.code).toBe(2);
    for (const form of FORMS) expect(r.err).toContain(form);
    expect(r.row?.wait_reason ?? null).toBeNull();
  }
});

test("a typed --until is stored on the wait, with a duration or none", async () => {
  const timed = await run(["waiting", "x", "--until", "dependency:B-2", "--minutes", "60"]);
  expect(timed.code).toBe(0);
  expect(timed.row).toMatchObject({ wait_until: "dependency:B-2", wait_minutes: 60 });
  const open = await run(["waiting", "full verify", "--until", "command:verify"], openVerify);
  expect(open.code).toBe(0);
  expect(open.row?.wait_until).toBe("command:verify");
  expect(open.row?.wait_minutes ?? null).toBeNull();
});

test("a refused condition leaves the session without a stop event", async () => {
  const r = await run(["waiting", "full verify", "--until", "verify-ended:"]);
  expect(r.code).toBe(2);
  expect(r.row?.wait_until ?? null).toBeNull();
});

test("the verify next: lines give plain advice and name no waiting condition", async () => {
  const { nextAction } = await import("../../../src/cli/verify.ts");
  const card = CardId.parse("A-1");
  expect(nextAction(card, { kind: "host-loaded", output: "" }, false)).not.toContain("--until");
  expect(
    nextAction(card, { kind: "hq-failed", detail: "x", cause: "version-mismatch" }, false),
  ).not.toContain("--until");
  expect(nextAction(card, { kind: "host-loaded", output: "" }, false)).toContain(
    "rerun verification",
  );
});

const REFUSED = "devd waiting: refused: no verify run is in flight for A-1; start it, then wait\n";

test("a stop on command:verify with no run in flight is refused and stores nothing", async () => {
  const r = await run(["waiting", "x", "--until", "command:verify"]);
  expect(r.code).toBe(1);
  expect(r.err).toBe(REFUSED);
  expect(r.row?.wait_until ?? null).toBeNull();
  expect(r.row?.status).toBe("running");
  expect(r.stops).toBe(0);
  const open = await run(["waiting", "x", "--until", "command:verify"], openVerify);
  expect(open.code).toBe(0);
  expect(open.row?.wait_until).toBe("command:verify");
});

test("another command is declared only with a live start and no end event", async () => {
  const until = ["waiting", "x", "--until", "command:review"];
  expect((await run(until, started("review", process.pid))).code).toBe(0);
  const dead = await run(until, started("review", 2_000_000_000));
  expect(dead.code).toBe(1);
  expect(dead.err).toContain("no review run is in flight for A-1");
  const ended = await run(until, (s) => {
    started("review", process.pid)(s);
    s.appendEvent("command.ok", {
      session: "e1",
      card: "A-1",
      command: "review",
      key: "A-1|review",
    });
  });
  expect(ended.code).toBe(1);
});

test("a start from another host counts while its session is not gone", async () => {
  const until = ["waiting", "x", "--until", "command:review"];
  const remote = (session: string, status: "running" | "gone") => (s: Store) => {
    s.insertSession({
      session_id: session,
      name: `eng:${session}`,
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "w",
      runtime: "fake",
      handle: session,
      cwd: "/w",
      status,
      started_at: 1,
    });
    s.appendEvent("command.started", {
      session,
      card: "A-1",
      command: "review",
      pid: 2_000_000_000,
      host: "worker-elsewhere",
    });
  };
  expect((await run(until, remote("w1", "running"))).code).toBe(0);
  expect((await run(until, remote("w2", "gone"))).code).toBe(1);
});
