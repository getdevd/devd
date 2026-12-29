import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REFRESH_CARD_MS, refreshSessionCard } from "../../../src/cli/card.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { cardTextReader } from "../../../src/cli/hook-gcloud.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { ExecOptions, Transport, TransportError } from "../../../src/remote/transport.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const KEY = "sentinel-refresh-key";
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
const SECRET = "secret-of-eng-1";
const NOT_RUN = () => {
  throw new Error("not used");
};
const ENGINEER = {
  DEVD_SESSION_ID: "eng-1",
  DEVD_SESSION_SECRET: SECRET,
  DEVD_ROLE: "engineer",
  DEVD_CARD: "w_A-1",
};

type Fault =
  | "transport"
  | "timeout"
  | "hq-exit"
  | "other-card"
  | "bad-json"
  | "store-dir"
  | "store-write"
  | null;

/** A home with its config and a store that holds the Engineer session of A-1 and its old text. */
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
  opened.value.insertSession({
    session_id: "eng-1",
    name: "eng:A-1",
    role: "engineer",
    card_id: "w_A-1",
    project: "p",
    machine: "m",
    runtime: "claude",
    handle: "eng-1",
    cwd: "/w",
    status: "running",
    started_at: 1,
    secret_hash: hashSessionSecret(SECRET),
  });
  opened.value.saveCardText({
    card_id: "w_A-1",
    connection: "c",
    ...OLD,
    saved_at: 5,
  });
  opened.value.close();
  function read<T>(f: (s: Store) => T): T {
    const s = Store.open(db, new FakeClock(2_000));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return f(s.value);
    } finally {
      s.value.close();
    }
  }
  return { home, db, read };
}

function depsOf(
  home: string,
  env: Record<string, string>,
  tracker: CliDeps["tracker"],
  transport?: Transport,
) {
  const log = { out: "", err: "" };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, ...env },
    cwd: "/nonexistent",
    out: (t) => {
      log.out += t;
    },
    err: (t) => {
      log.err += t;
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
  return { deps, log };
}

/** HQ holds the key and the tracker text; a worker holds no key and calls HQ over a bridge. */
function world(fault: Fault = null) {
  const hqHome = homeOf({});
  const keyFile = join(hqHome.home, "linear.key");
  writeFileSync(keyFile, `${KEY}\n`);
  writeFileSync(
    join(hqHome.home, ".devd", "config.json"),
    JSON.stringify({ connections: CONNECTIONS, projects: PROJECTS, linear: { key_file: keyFile } }),
  );
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
  ]);
  fake.put("A-1", "In Progress");
  fake.descriptions.set("A-1", NEW_TEXT);
  if (fault === "hq-exit") fake.failOps.add("card");
  const hq = async (argv: readonly string[], env: Record<string, string>) => {
    const { deps, log } = depsOf(hqHome.home, env, fakeFactory({ c: fake }).factory);
    return { code: await main(argv, deps), ...log };
  };
  const seen: { argv: string[]; opts: ExecOptions | undefined }[] = [];
  const bridge: Transport = {
    async exec(_machine, argv, opts) {
      seen.push({ argv: [...argv], opts });
      if (fault === "transport")
        return err<TransportError>({ kind: "spawn-failed", executable: "ssh", detail: "refused" });
      if (fault === "timeout")
        return err<TransportError>({ kind: "timeout", timeoutMs: opts?.timeoutMs ?? 0 });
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
      if (fault === "bad-json") return ran(0, "{not json", "");
      if (fault === "other-card") return ran(0, res.out.replace('"A-1"', '"A-2"'), "");
      return ran(res.code, res.out, res.err);
    },
  };
  const worker = homeOf({ hq: { host: "hq.net", user: "dev", key: "/keys/id" } });
  if (fault === "store-dir") {
    const cfg = join(worker.home, ".devd", "config.json");
    const dir = join(worker.home, "a-dir");
    mkdirSync(dir);
    writeFileSync(cfg, JSON.stringify({ ...JSON.parse(readFileSync(cfg, "utf8")), db_path: dir }));
  }
  if (fault === "store-write") {
    // Every write of a card text fails inside the store.
    const db = new Database(worker.db);
    for (const op of ["INSERT", "UPDATE"])
      db.run(
        `CREATE TRIGGER no_${op} BEFORE ${op} ON card_texts BEGIN SELECT RAISE(ABORT, 'no write'); END`,
      );
    db.close();
  }
  const noTracker: CliDeps["tracker"] = () => {
    throw new Error("the worker opens no tracker");
  };
  const on = (env: Record<string, string> = ENGINEER) =>
    depsOf(worker.home, env, noTracker, bridge);
  const saved = () => worker.read((s) => s.getCardText("w_A-1", "c"));
  const hqSaved = () => hqHome.read((s) => s.getCardText("w_A-1", "c"));
  const hqReads = () => hqHome.read((s) => s.eventsOfKind("card.text-read"));
  const workerReads = () => worker.read((s) => s.eventsOfKind("card.text-read"));
  return { hq, seen, on, saved, hqSaved, hqReads, workerReads };
}

const warnings = (text: string) =>
  text.split("\n").filter((l) => l.startsWith("devd: warning: could not refresh card w_A-1"));

test("one read-only HQ call of 15 s saves the tracker text and writes nothing to stderr", async () => {
  const w = world();
  const { deps, log } = w.on();
  await refreshSessionCard(deps);
  expect(log.err).toBe("");
  expect(w.seen).toHaveLength(1);
  const argv = w.seen[0]?.argv ?? [];
  expect(argv.slice(argv.indexOf("devd") + 1)).toEqual([
    "card",
    "show",
    "w_A-1",
    "--forwarded",
    "--body",
    "--json",
  ]);
  expect(argv.slice(argv.indexOf("env"), argv.indexOf("devd"))).toContain("DEVD_READ_ONLY=1");
  expect(w.seen[0]?.opts?.timeoutMs).toBe(REFRESH_CARD_MS);
  expect(REFRESH_CARD_MS).toBe(15_000);
  expect(w.saved()?.description).toBe(NEW_TEXT);
  expect(w.workerReads()).toHaveLength(0);
  // HQ read the tracker but kept its own row and recorded no Engineer read.
  expect(w.hqSaved()).toMatchObject({ ...OLD, saved_at: 5 });
  expect(w.hqReads()).toHaveLength(0);
});

const FAULTS: readonly Exclude<Fault, null | "store-dir">[] = [
  "transport",
  "timeout",
  "hq-exit",
  "other-card",
  "bad-json",
  "store-write",
];
for (const fault of FAULTS) {
  test(`${fault}: one warning line, the saved text is unchanged`, async () => {
    const w = world(fault);
    const { deps, log } = w.on();
    await refreshSessionCard(deps);
    expect(w.seen).toHaveLength(1);
    expect(warnings(log.err)).toHaveLength(1);
    expect(log.err.split("\n").filter(Boolean)).toHaveLength(1);
    expect(log.err).toEndWith("; using the saved text\n");
    expect(w.saved()).toMatchObject({ ...OLD, saved_at: 5 });
  });
}

test("a store path that cannot open gives one warning line and the call resolves", async () => {
  const w = world("store-dir");
  const { deps, log } = w.on();
  await refreshSessionCard(deps);
  expect(w.seen).toHaveLength(1);
  expect(warnings(log.err)).toHaveLength(1);
  expect(log.err.split("\n").filter(Boolean)).toHaveLength(1);
});

test("outside an Engineer session of a card on a worker no call is made", async () => {
  const w = world();
  const { DEVD_CARD: _, ...noCard } = ENGINEER;
  for (const env of [
    { ...ENGINEER, DEVD_ROLE: "tl" },
    noCard,
    { ...ENGINEER, DEVD_READ_ONLY: "1" },
    { DEVD_ROLE: "engineer", DEVD_CARD: "A-1" },
  ]) {
    const { deps, log } = w.on(env);
    await refreshSessionCard(deps);
    expect(log.err).toBe("");
  }
  expect(w.seen).toHaveLength(0);
  expect(w.saved()).toMatchObject({ ...OLD, saved_at: 5 });
});

test("a read-only forwarded show on HQ prints the tracker text and keeps HQ's row and stamp", async () => {
  const w = world();
  const res = await w.hq(["card", "show", "A-1", "--forwarded", "--body", "--json"], {
    ...ENGINEER,
    DEVD_READ_ONLY: "1",
  });
  expect(res.code).toBe(0);
  expect(JSON.parse(res.out)).toMatchObject({ id: "A-1", description: NEW_TEXT });
  expect(w.hqSaved()).toMatchObject({ ...OLD, saved_at: 5 });
  expect(w.hqReads()).toHaveLength(0);
});

for (const command of ["review", "ship", "pmv", "verify"]) {
  test(`devd ${command} refreshes the session's card before it runs`, async () => {
    const w = world();
    const { deps } = w.on();
    await main([command, "--help-not-a-flag"], deps);
    expect(w.seen.filter((c) => c.argv.includes("show"))).toHaveLength(1);
    expect(w.saved()?.description).toBe(NEW_TEXT);
  });

  test(`devd ${command} with HQ down keeps the old text and warns once`, async () => {
    const w = world("transport");
    const { deps, log } = w.on();
    await main([command, "--help-not-a-flag"], deps);
    expect(warnings(log.err)).toHaveLength(1);
    expect(w.saved()).toMatchObject({ ...OLD, saved_at: 5 });
  });
}

test("a command that does not judge the card makes no call", async () => {
  const w = world();
  const { deps } = w.on();
  await main(["card", "list", "--bogus"], deps);
  expect(w.seen).toHaveLength(0);
});

test("the guard's card reader returns the tracker text, and the old text when HQ fails", async () => {
  const w = world();
  const fresh = await cardTextReader(w.on().deps)();
  expect(fresh).toEqual({ ok: true, text: expect.stringContaining(NEW_TEXT) });
  const down = world("transport");
  const { deps, log } = down.on();
  const old = await cardTextReader(deps)();
  expect(old).toEqual({ ok: true, text: `# ${OLD.title}\n\n${OLD.description}` });
  expect(warnings(log.err)).toHaveLength(1);
});
