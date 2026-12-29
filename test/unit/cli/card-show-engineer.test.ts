import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Transport, TransportError } from "../../../src/remote/transport.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const KEY = "sentinel-show-key";
const CONNECTIONS = {
  c: {
    kind: "linear",
    workspace: "w",
    team: "A",
    api_key_env: "DEVD_TEST_LINEAR_KEY",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  },
};
const PROJECTS = { p: { repo: "/r", connection: "c" } };
const NEW_TEXT = "criterion 4: one group";
const OLD = { title: "old title", description: "criterion 4: three groups" };
const secretOf = (sid: string) => `secret-of-${sid}`;
const NOT_RUN = () => {
  throw new Error("not used");
};
const HQ_FAIL_CODE = 47;
const SHOW = ["card", "show", "A-1", "--body", "--project", "p"];

type Fault = "transport" | "hq-exit" | "no-key" | null;
type Tracker = CliDeps["tracker"];

/** A home with its config and a store that holds the Engineer sessions of A-1 and A-2. */
function homeOf(config: Record<string, unknown>) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: CONNECTIONS, projects: PROJECTS, ...config }),
  );
  const db = join(home, ".devd", "devd.db");
  const opened = Store.open(db, new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const sessions: [string, string][] = [
    ["eng-1", "w_A-1"],
    ["eng-2", "w_A-2"],
  ];
  for (const [session_id, card_id] of sessions) {
    opened.value.insertSession({
      session_id,
      name: `eng:${card_id}`,
      role: "engineer",
      card_id,
      project: "p",
      machine: "m",
      runtime: "claude",
      handle: session_id,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(secretOf(session_id)),
    });
  }
  opened.value.saveCardText({
    card_id: "w_A-1",
    connection: "c",
    ...OLD,
    saved_at: 5,
  });
  opened.value.close();
  /** Reads the store after a call. */
  function read<T>(f: (s: Store) => T): T {
    const s = Store.open(db, new FakeClock(2_000));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return f(s.value);
    } finally {
      s.value.close();
    }
  }
  return { home, read };
}

function cliOf(home: string, tracker: Tracker, transport?: Transport) {
  return async (argv: readonly string[], env: Record<string, string>) => {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, ...env },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker,
      reviewer: NOT_RUN,
      verifyResults: storedVerifyResults,
      runner: NOT_RUN,
      git: gitRunner,
      codeHost: NOT_RUN,
      readStdin: async () => "",
      ...(transport === undefined ? {} : { transport }),
    };
    return { code: await main(argv, deps), out, err: errText };
  };
}

function trackerOf() {
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put("A-1", "In Progress");
  fake.put("A-2", "In Progress");
  fake.descriptions.set("A-1", NEW_TEXT);
  fake.comments.push({ id: "A-1", body: "a note" });
  return fake;
}

/** HQ holds the key only in its key file. A worker holds no key and calls HQ over the bridge. */
function world(fault: Fault = null) {
  const hqHome = homeOf({});
  const keyFile = join(hqHome.home, "linear.key");
  if (fault !== "no-key") writeFileSync(keyFile, `${KEY}\n`);
  writeFileSync(
    join(hqHome.home, ".devd", "config.json"),
    JSON.stringify({
      connections: CONNECTIONS,
      projects: PROJECTS,
      linear: { key_file: keyFile },
    }),
  );
  const fake = trackerOf();
  if (fault === "hq-exit") fake.failOps.add("card");
  const hq = cliOf(hqHome.home, fakeFactory({ c: fake }).factory);
  const seen: string[][] = [];
  const bridge: Transport = {
    async exec(_machine, argv, opts) {
      seen.push([...argv]);
      if (fault === "transport") {
        return err<TransportError>({ kind: "spawn-failed", executable: "ssh", detail: "refused" });
      }
      const at = argv.indexOf("env");
      const devd = argv.indexOf("devd");
      const env = Object.fromEntries(
        argv
          .slice(at + 1, devd)
          .map((a) => [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]),
      );
      const secret = opts?.stdin?.trim();
      const res = await hq(argv.slice(devd + 1), {
        ...env,
        ...(secret === undefined ? {} : { DEVD_SESSION_SECRET: secret }),
      });
      // A distinctive code shows that the worker passes HQ's exit code through.
      return ran(res.code === 0 ? 0 : HQ_FAIL_CODE, res.out, res.err);
    },
  };
  const worker = homeOf({ hq: { host: "hq.net", user: "dev", key: "/keys/id" } });
  const noTracker: Tracker = () => {
    throw new Error("the worker opens no tracker");
  };
  const run = cliOf(worker.home, noTracker, bridge);
  const saved = () => worker.read((s) => s.getCardText("w_A-1", "c"));
  const reads = () => worker.read((s) => s.eventsOfKind("card.text-read"));
  return { hq, fake, seen, run, saved, reads, worker };
}

const ENGINEER = {
  DEVD_SESSION_ID: "eng-1",
  DEVD_SESSION_SECRET: secretOf("eng-1"),
  DEVD_ROLE: "engineer",
  DEVD_CARD: "w_A-1",
};
const trackerReads = (fake: FakeTracker) => fake.calls.filter((c) => c.op === "card");

test("show --body from an Engineer on a worker goes to HQ once and prints the new body", async () => {
  const w = world();
  const res = await w.run(SHOW, ENGINEER);
  expect(res.err).toBe("");
  expect(res.code).toBe(0);
  expect(w.seen).toHaveLength(1);
  const sent = w.seen[0]?.slice(w.seen[0].indexOf("devd") + 1) ?? [];
  expect(sent.slice(0, 3)).toEqual(["card", "show", "A-1"]);
  for (const flag of ["--body", "--json", "--forwarded"]) expect(sent).toContain(flag);
  const [line, blank, ...rest] = res.out.split("\n");
  expect(line).toStartWith("A-1  In Progress  ");
  expect(blank).toBe("");
  expect(rest.join("\n")).toBe(`${NEW_TEXT}\n\nComment: a note`);
  expect(JSON.stringify(w.seen) + res.out).not.toContain(KEY);
});

test("the worker's saved text becomes the text HQ read, and the read is recorded", async () => {
  const w = world();
  expect(w.saved()).toMatchObject(OLD);
  expect(w.reads()).toHaveLength(0);
  expect((await w.run(SHOW, ENGINEER)).code).toBe(0);
  const saved = w.saved();
  expect(saved?.description).toBe(NEW_TEXT);
  expect(saved?.title).not.toBe(OLD.title);
  expect(w.reads().map((e) => e.data.card)).toEqual(["w_A-1"]);
});

test("under DEVD_READ_ONLY=1 the body prints and nothing is saved", async () => {
  const w = world();
  const res = await w.run(SHOW, { ...ENGINEER, DEVD_READ_ONLY: "1" });
  expect(res.code).toBe(0);
  expect(res.out).toContain(NEW_TEXT);
  expect(w.saved()).toMatchObject(OLD);
  expect(w.reads()).toHaveLength(0);
});

test("--json prints HQ's line unchanged; a call without --body forwards without it", async () => {
  const w = world();
  const direct = await w.hq([...SHOW, "--json", "--forwarded"], ENGINEER);
  expect(direct.code).toBe(0);
  expect(JSON.parse(direct.out)).toMatchObject({ id: "A-1", description: NEW_TEXT });
  const json = await w.run([...SHOW, "--json"], ENGINEER);
  expect(json).toEqual({ code: 0, out: direct.out, err: "" });
  const plainHq = await w.hq(["card", "show", "A-1", "--project", "p", "--forwarded"], ENGINEER);
  const plain = await w.run(["card", "show", "A-1", "--project", "p"], ENGINEER);
  expect(plain).toEqual({ code: 0, out: plainHq.out, err: "" });
  expect(plain.out).toStartWith("A-1  In Progress  ");
  expect(w.seen.at(-1)).not.toContain("--body");
  expect(w.seen.at(-1)).toContain("--forwarded");
});

test("a transport failure exits nonzero with that error and leaves the saved text", async () => {
  const w = world("transport");
  const res = await w.run(SHOW, ENGINEER);
  expect(res.code).not.toBe(0);
  expect(w.seen).toHaveLength(1);
  expect(res.err).toContain("refused");
  expect(res.out).toBe("");
  expect(w.saved()).toMatchObject({ ...OLD, saved_at: 5 });
  expect(w.reads()).toHaveLength(0);
});

test("an HQ failure passes HQ's exit code and stderr through and leaves the saved text", async () => {
  const w = world("hq-exit");
  const direct = await w.hq([...SHOW, "--json", "--forwarded"], ENGINEER);
  expect(direct.code).not.toBe(0);
  expect(direct.err).not.toBe("");
  const res = await w.run(SHOW, ENGINEER);
  expect(w.seen).toHaveLength(1);
  expect(res).toEqual({ code: HQ_FAIL_CODE, out: "", err: direct.err });
  expect(w.saved()).toMatchObject({ ...OLD, saved_at: 5 });
  expect(w.reads()).toHaveLength(0);
});

test("HQ refuses an unknown sender before it reads the key file", async () => {
  const w = world("no-key");
  const argv = [...SHOW, "--json", "--forwarded"];
  const anon = await w.hq(argv, {});
  expect(anon.err).toContain("no session identity");
  const other = await w.hq(argv, {
    DEVD_SESSION_ID: "eng-2",
    DEVD_SESSION_SECRET: secretOf("eng-2"),
    DEVD_ROLE: "engineer",
  });
  expect(other.err).toContain("assigned to A-2, not A-1");
  const known = await w.hq(argv, ENGINEER);
  expect(known.code).not.toBe(0);
  expect(known.err).not.toContain("assigned to");
  expect(known.err).toContain("linear.key");
});

test("HQ refuses a forwarded show from another card's session or with no identity", async () => {
  const w = world();
  const argv = [...SHOW, "--json", "--forwarded"];
  const other = await w.hq(argv, {
    DEVD_SESSION_ID: "eng-2",
    DEVD_SESSION_SECRET: secretOf("eng-2"),
    DEVD_ROLE: "engineer",
  });
  expect(other.code).not.toBe(0);
  expect(other.err).toContain("assigned to A-2, not A-1");
  const anon = await w.hq(argv, {});
  expect(anon.code).not.toBe(0);
  expect(anon.err).toContain("no session identity");
  expect(other.out + anon.out).toBe("");
  expect(trackerReads(w.fake)).toHaveLength(0);
  expect((await w.hq(argv, ENGINEER)).code).toBe(0);
  expect(trackerReads(w.fake)).toHaveLength(1);
});

test("outside an Engineer session a worker reads no key: refused, no tracker read, HQ not called", async () => {
  const w = world();
  const fake = trackerOf();
  const keyed = cliOf(w.worker.home, fakeFactory({ c: fake }).factory, {
    async exec(_machine, argv) {
      w.seen.push([...argv]);
      return err<TransportError>({ kind: "spawn-failed", executable: "ssh", detail: "no call" });
    },
  });
  const res = await keyed(SHOW, { DEVD_TEST_LINEAR_KEY: KEY, DEVD_ROLE: "tl" });
  expect(res.code).toBe(2);
  expect(res.err).toContain("workers have no tracker key; this goes through HQ");
  expect(res.out).not.toContain(NEW_TEXT);
  expect(w.seen).toHaveLength(0);
  expect(trackerReads(fake)).toHaveLength(0);
});
