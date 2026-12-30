/** `devd config set`: the allowlist, the refusals, the safe write, the log and the tell. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ConfigSetKey } from "../../../src/cli/config.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { placementOf } from "../../../src/sessions/spawn.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { fakeWorker } from "../../helpers/fake-worker.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Loaded inside the tests, so a base without the module fails by assertion, not by a load error. */
async function loadConfigModule() {
  const mod = await import("../../../src/cli/config.ts").catch(() => null);
  expect(mod?.CONFIG_SET_KEYS).toBeDefined();
  if (mod === null) throw new Error("src/cli/config.ts is missing");
  return mod;
}

const SID = "55555555-5555-4555-8555-555555555555";
const clock = new FakeClock(1_700_000_000_000);
const TL = { DEVD_ROLE: "tl" };
const EM = { DEVD_ROLE: "em", DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: SID };

function world(config: object = {}) {
  const repo = tempDir();
  const full = { projects: { devd: { repo } }, ...config };
  const home = homeWith(full);
  const dir = join(home, ".devd");
  mkdirSync(join(dir, "locks"));
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: SID,
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  opened.value.close();
  return { home, dir, file: join(dir, "config.json"), repo };
}
type World = ReturnType<typeof world>;

const set = (w: World, args: string[], env: Record<string, string> = TL) =>
  run(["config", "set", ...args], { home: w.home, clock, env });
// The -shm and -wal files are SQLite scratch files of a connection that read the database.
const files = (dir: string) =>
  readdirSync(dir)
    .filter((f) => !/-(shm|wal)$/.test(f))
    .sort();
const messages = (w: World) => {
  const s = Store.open(join(w.dir, "devd.db"), clock);
  if (!s.ok) throw new Error("store");
  try {
    return s.value.messagesOf(["em"]);
  } finally {
    s.value.close();
  }
};
/** The log's lines without `store_open`: every open of the store logs one, and it is no change. */
const logText = (w: World) =>
  existsSync(join(w.dir, "devd.log"))
    ? readFileSync(join(w.dir, "devd.log"), "utf8")
        .split("\n")
        .filter((l) => !l.includes('"kind":"store_open"'))
        .join("\n")
    : "";

/** Snapshot of everything a refusal must not change. */
const snapshot = (w: World) => ({
  files: files(w.dir),
  config: readFileSync(w.file, "utf8"),
  log: logText(w),
  messages: messages(w).length,
});

test("tick.waiting_wake_min is written and a bad value is refused", async () => {
  const w = world();
  expect((await set(w, ["tick.waiting_wake_min", "45"])).code).toBe(0);
  const written = readFileSync(w.file, "utf8");
  expect(JSON.parse(written).tick.waiting_wake_min).toBe(45);
  expect((await set(w, ["tick.waiting_wake_min", "0"])).code).not.toBe(0);
  expect(readFileSync(w.file, "utf8")).toBe(written);
});

test("watchdog.idle_repeat_limit and watchdog.nudge_minutes are written; a bad value is refused", async () => {
  const w = world();
  expect((await set(w, ["watchdog.idle_repeat_limit", "4"])).code).toBe(0);
  const written = readFileSync(w.file, "utf8");
  expect(JSON.parse(written).watchdog.idle_repeat_limit).toBe(4);
  expect((await set(w, ["watchdog.idle_repeat_limit", "0"])).code).not.toBe(0);
  expect((await set(w, ["watchdog.nudge_minutes", "1.5"])).code).not.toBe(0);
  expect(readFileSync(w.file, "utf8")).toBe(written);
  expect((await set(w, ["watchdog.nudge_minutes", "3"])).code).toBe(0);
  expect(JSON.parse(readFileSync(w.file, "utf8")).watchdog.nudge_minutes).toBe(3);
});

test("the usage text lists both watchdog idle keys", async () => {
  const w = world();
  const out = await set(w, []);
  const text = JSON.stringify(out);
  expect(text).toContain("watchdog.nudge_minutes");
  expect(text).toContain("watchdog.idle_repeat_limit");
});

test("blocked.after_min validates the supported range", async () => {
  const w = world();
  expect((await set(w, ["blocked.after_min", "20"])).code).toBe(0);
  for (const value of ["0", "121", "1.5"])
    expect((await set(w, ["blocked.after_min", value])).code).not.toBe(0);
});

describe("CONFIG_SET_KEYS", () => {
  test("holds exactly these keys with their targets", async () => {
    const { CONFIG_SET_KEYS } = await loadConfigModule();
    expect(CONFIG_SET_KEYS).toEqual([
      { key: "tick.release_project", target: "machine" },
      { key: "tick.interval_seconds", target: "machine" },
      { key: "blocked.after_min", target: "machine" },
      { key: "tick.step_error_limit", target: "machine" },
      { key: "tick.step_retry_minutes", target: "machine" },
      { key: "tick.auto_spawn", target: "machine" },
      { key: "spec.rounds", target: "machine" },
      { key: "tick.paused", target: "machine" },
      { key: "machines.<name>.engineers", target: "machine" },
      { key: "machines.<name>.keep_until", target: "machine" },
      { key: "connections.<name>.app", target: "machine" },
      { key: "hook.batch_minutes.tl", target: "machine" },
      { key: "hook.batch_minutes.em", target: "machine" },
      { key: "effort.em", target: "machine" },
      { key: "effort.tl", target: "machine" },
      { key: "effort.engineer", target: "machine" },
      { key: "tracker_project", target: "project" },
      { key: "focus_epic", target: "project" },
      { key: "lead_policy", target: "project" },
      { key: "verifier_secrets", target: "project" },
      { key: "pmv_environment", target: "repo" },
      { key: "release.mode", target: "repo" },
      { key: "release.staging_command", target: "repo" },
      { key: "release.after_commits", target: "repo" },
      { key: "em.digest_interval_seconds", target: "machine" },
      { key: "em.owner_reminder_minutes", target: "machine" },
      { key: "chief_of_staff.loop_minutes", target: "machine" },
      { key: "rank.keys", target: "machine", emOnly: true },
      { key: "ask.escalate_minutes.tl", target: "machine" },
      { key: "ask.escalate_minutes.em", target: "machine" },
      { key: "ask.escalate_minutes.lead", target: "machine" },
      { key: "verify.targeted_cmd", target: "repo" },
      { key: "verify.test_globs", target: "repo" },
      { key: "owner_push.blocker_reminder_minutes", target: "machine" },
      { key: "em.quiet_start", target: "machine" },
      { key: "em.quiet_end", target: "machine" },
      { key: "em.timezone", target: "machine" },
      { key: "tick.groom_wakes_per_hour", target: "machine" },
      { key: "tick.ready_floor", target: "machine" },
      { key: "tick.groom_max_concurrent", target: "machine" },
      { key: "tick.pass_budget_ms", target: "machine" },
      { key: "tick.reads_per_pass", target: "machine" },
      { key: "tick.tells_per_pass", target: "machine" },
      { key: "tick.groom_ms", target: "machine" },
      { key: "tick.groom_reads", target: "machine" },
      { key: "tick.slow_stages_ms", target: "machine" },
      { key: "tick.rows_budget_ms", target: "machine" },
      { key: "tick.tracker_reserve_ms", target: "machine" },
      { key: "tick.stage_reserve_ms", target: "machine" },
      { key: "tick.cache_audit_minutes", target: "machine" },
      { key: "tick.cache_audit_reads", target: "machine" },
      { key: "tick.waiting_wake_min", target: "machine" },
      { key: "tick.base_red_timeout_seconds", target: "machine" },
      { key: "watchdog.nudge_minutes", target: "machine" },
      { key: "watchdog.idle_repeat_limit", target: "machine" },
      { key: "max_engineers", target: "project" },
      { key: "models.step_up", target: "machine" },
      { key: "models.engineer", target: "machine" },
      { key: "models.engineer.default", target: "machine" },
      ...["doc", "config", "bug", "feature"].flatMap((t) =>
        [t, `${t}.small`, `${t}.medium`, `${t}.large`].map(
          (k): ConfigSetKey => ({
            key: `models.engineer.${k}`,
            target: "machine",
          }),
        ),
      ),
      { key: "teams", target: "project" },
      { key: "owns", target: "project", emOnly: true },
      { key: "card_team", target: "project" },
      { key: "card_project", target: "project" },
      { key: "card_parent_required", target: "project" },
      { key: "card_parent_default", target: "project" },
      { key: "machines.<name>.repos", target: "machine" },
      { key: "projects.<name>.repos", target: "machine" },
      { key: "projects.<name>.repo", target: "machine" },
      { key: "staging_signin", target: "machine" },
      { key: "staging_logs", target: "machine" },
      { key: "retro.fix_project", target: "machine" },
      { key: "release.sync_machines", target: "machine" },
      { key: "design_doc", target: "machine" },
      { key: "tick.start_without_tl", target: "machine" },
      { key: "answerer_shadow", target: "machine" },
      { key: "chief_of_staff.alone", target: "machine" },
      { key: "chief_of_staff.display_name", target: "machine" },
      { key: "block_decider.daily_usd", target: "machine" },
    ]);
  });
});

describe("refusals", () => {
  const cases: [string, string[], Record<string, string>, string, object?][] = [
    [
      "an Engineer",
      ["tick.release_project", "devd"],
      { DEVD_ROLE: "engineer" },
      "an Engineer session cannot change the config; ask the TL",
    ],
    [
      "no role",
      ["tick.release_project", "devd"],
      {},
      "only a TL or EM session may change the config",
    ],
    [
      "a verifier",
      ["tick.release_project", "devd"],
      { DEVD_ROLE: "verifier" },
      "only a TL or EM session may change the config",
    ],
    [
      "a worker",
      ["tick.release_project", "devd"],
      TL,
      "devd config set runs on HQ only; this machine is a worker",
      { hq: { host: "h", user: "u", key: "/k" } },
    ],
    ["a key not in the list", ["claude_model", "x"], TL, "claude_model is not a key"],
    ["a value the schema refuses", ["blocked.after_min", "0"], TL, "after_min"],
    ["a project key without --project", ["tracker_project", "x"], TL, "needs --project"],
    [
      "an unknown project",
      ["--project", "nope", "tracker_project", "x"],
      TL,
      "no project named nope",
    ],
    [
      "a machine key with --project",
      ["--project", "devd", "tick.release_project", "devd"],
      TL,
      "--project",
    ],
  ];
  for (const [name, args, env, text, extra] of cases) {
    test(`${name} exits 2 and changes nothing`, async () => {
      const w = world(extra);
      const before = snapshot(w);
      const r = await set(w, args, env);
      expect(r.code).toBe(2);
      expect(r.err).toContain(`refused config-set: `);
      expect(r.err).toContain(text);
      expect(snapshot(w)).toEqual(before);
    });
  }

  test("an unlisted key lists the allowed keys", async () => {
    const r = await set(world(), ["claude_model", "x"]);
    expect(r.err).toContain(
      "allowed: tick.release_project, tick.interval_seconds, blocked.after_min, tick.step_error_limit, tick.step_retry_minutes, tick.auto_spawn, spec.rounds, tick.paused, machines.<name>.engineers, machines.<name>.keep_until, connections.<name>.app, hook.batch_minutes.tl, hook.batch_minutes.em, effort.em, effort.tl, effort.engineer, tracker_project, focus_epic, lead_policy, verifier_secrets, pmv_environment, release.mode, release.staging_command, release.after_commits, em.digest_interval_seconds, em.owner_reminder_minutes, chief_of_staff.loop_minutes, rank.keys",
    );
  });
});

describe("em.digest_interval_seconds", () => {
  test("an EM sets it on a config with no em section", async () => {
    const w = world();
    const r = await set(w, ["em.digest_interval_seconds", "120"], EM);
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(w.file, "utf8")).em).toEqual({ digest_interval_seconds: 120 });
  });

  test("a value below 60 exits non-zero and leaves the file", async () => {
    const w = world();
    const before = readFileSync(w.file, "utf8");
    const r = await set(w, ["em.digest_interval_seconds", "30"], EM);
    expect(r.code).not.toBe(0);
    expect(readFileSync(w.file, "utf8")).toBe(before);
  });
});

describe("a set", () => {
  test("writes the key, backs up, logs and tells the owner", async () => {
    const w = world();
    const old = readFileSync(w.file, "utf8");
    const r = await set(w, ["--project", "devd", "tracker_project", "demo 1.5"], EM);
    expect(r).toEqual({
      code: 0,
      out: 'set projects.devd.tracker_project: unset -> "demo 1.5"\n',
      err: "",
    });
    const now = JSON.parse(readFileSync(w.file, "utf8"));
    expect(now).toEqual({ projects: { devd: { repo: w.repo, tracker_project: "demo 1.5" } } });
    const baks = files(w.dir).filter((f) => f.startsWith("config.json.bak-"));
    expect(baks).toHaveLength(1);
    expect(baks[0]).toMatch(/^config\.json\.bak-\d{8}T\d{6}Z$/);
    expect(readFileSync(join(w.dir, baks[0] ?? ""), "utf8")).toBe(old);
    const lines = logText(w).trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      kind: "message",
      level: "info",
      text: `config set projects.devd.tracker_project: unset -> "demo 1.5" by ${SID}`,
    });
    const sent = messages(w);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: "message",
      from_addr: SID,
      to_addr: "em",
      text: 'devd config: projects.devd.tracker_project changed from unset to "demo 1.5"',
    });
    expect(files(w.dir).some((f) => f.includes(".tmp-"))).toBe(false);
  });

  test("the same value again is unchanged and writes nothing", async () => {
    const w = world();
    await set(w, ["--project", "devd", "tracker_project", "x"]);
    const before = snapshot(w);
    const r = await set(w, ["--project", "devd", "tracker_project", "x"]);
    expect(r).toEqual({ code: 0, out: "unchanged projects.devd.tracker_project\n", err: "" });
    expect(snapshot(w)).toEqual(before);
  });

  test("a hard link keeps the old bytes, a mode is kept and no temp file stays", async () => {
    const w = world();
    chmodSync(w.file, 0o640);
    const link = join(w.dir, "link.json");
    linkSync(w.file, link);
    const old = readFileSync(w.file, "utf8");
    expect((await set(w, ["--project", "devd", "tracker_project", "y"])).code).toBe(0);
    expect(readFileSync(link, "utf8")).toBe(old);
    expect(statSync(w.file).mode & 0o777).toBe(0o640);
    expect(files(w.dir).some((f) => f.includes(".tmp-"))).toBe(false);
  });

  test("two sets in the same second leave two backups of the bytes before each", async () => {
    const w = world();
    const first = readFileSync(w.file, "utf8");
    await set(w, ["--project", "devd", "tracker_project", "a"]);
    const second = readFileSync(w.file, "utf8");
    await set(w, ["--project", "devd", "tracker_project", "b"]);
    const baks = files(w.dir)
      .filter((f) => f.includes(".bak-"))
      .map((f) => readFileSync(join(w.dir, f), "utf8"));
    expect(baks.sort()).toEqual([first, second].sort());
  });

  test("a repo key goes into the repo config with no default added", async () => {
    const w = world();
    mkdirSync(join(w.repo, ".devd"));
    const repoFile = join(w.repo, ".devd", "config.json");
    writeFileSync(repoFile, JSON.stringify({ lint: ["l"], test: ["t"], test_report: "r.xml" }));
    const good = '{"name":"web","base_url":"https://x.test"}';
    const r = await set(w, ["--project", "devd", "pmv_environment", good]);
    expect(r.out).toContain("set pmv_environment (repo of devd): unset -> ");
    expect(JSON.parse(readFileSync(repoFile, "utf8"))).toEqual({
      lint: ["l"],
      test: ["t"],
      test_report: "r.xml",
      pmv_environment: { name: "web", base_url: "https://x.test" },
    });
    const before = readFileSync(repoFile, "utf8");
    const bad = await set(w, [
      "--project",
      "devd",
      "pmv_environment",
      '{"name":"web","base_url":"ftp://x"}',
    ]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("pmv_environment");
    expect(readFileSync(repoFile, "utf8")).toBe(before);
    const two = await set(w, [
      "--project",
      "devd",
      "pmv_environment",
      '{"name":"","base_url":"ftp://x"}',
    ]);
    expect(two.code).toBe(2);
    expect(two.err.trimEnd().split("\n")).toHaveLength(1);
    expect(two.err).toContain("pmv_environment.name");
    expect(two.err).toContain("pmv_environment.base_url");
  });
});

describe("release.mode", () => {
  const repoFile = (w: World) => {
    mkdirSync(join(w.repo, ".devd"));
    const file = join(w.repo, ".devd", "config.json");
    writeFileSync(file, JSON.stringify({ lint: ["l"], test: ["t"], test_report: "r.xml" }));
    return file;
  };

  test("the TL sets it and the change is logged", async () => {
    const w = world();
    const file = repoFile(w);
    const tlSid = "66666666-6666-4666-8666-666666666666";
    const opened = Store.open(join(w.dir, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.insertSession({
      session_id: tlSid,
      name: "tl:devd",
      role: "tl",
      card_id: null,
      project: "devd",
      machine: "hq",
      runtime: "claude",
      handle: "h2",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    opened.value.close();
    const r = await set(w, ["--project", "devd", "release.mode", "auto"], {
      DEVD_ROLE: "tl",
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: tlSid,
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8")).release).toEqual({ mode: "auto" });
    expect(JSON.parse(logText(w)).text).toBe(
      `config set release.mode (repo of devd): unset -> "auto" by ${tlSid}`,
    );
  });

  test("the EM sets it", async () => {
    const w = world();
    const file = repoFile(w);
    const r = await set(w, ["--project", "devd", "release.mode", "merge"], EM);
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8")).release).toEqual({ mode: "merge" });
  });

  test("an Engineer is refused and another value leaves the file as it was", async () => {
    const w = world();
    const file = repoFile(w);
    const before = readFileSync(file, "utf8");
    const eng = await set(w, ["--project", "devd", "release.mode", "auto"], {
      DEVD_ROLE: "engineer",
    });
    expect(eng.code).toBe(2);
    const bad = await set(w, ["--project", "devd", "release.mode", "sometimes"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("release.mode");
    expect(bad.err).not.toContain("is not a key");
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});

describe("failures while writing", () => {
  async function deps(w: World, err: string[]) {
    const { depsFor } = await import("../../helpers/hq-world.ts");
    return depsFor(
      { home: w.home, clock, env: EM },
      () => {},
      (t) => err.push(t),
    );
  }
  const args = ["set", "--project", "devd", "tracker_project", "z"];

  test("a failed temp write exits 1, leaves the file, no temp file, and keeps the backup", async () => {
    const { CONFIG_SET_KEYS, configSetWith, REAL_CONFIG_FILES } = await loadConfigModule();
    const w = world();
    const before = readFileSync(w.file, "utf8");
    const err: string[] = [];
    const code = await configSetWith(CONFIG_SET_KEYS, args, await deps(w, err), {
      ...REAL_CONFIG_FILES,
      writeTemp: (path) => {
        writeFileSync(path, "{ partial");
        throw new Error("disk full");
      },
    });
    expect(code).toBe(1);
    expect(err.join("")).toContain("devd config set: temp write: disk full");
    expect(readFileSync(w.file, "utf8")).toBe(before);
    expect(files(w.dir).some((f) => f.includes(".tmp-"))).toBe(false);
    expect(files(w.dir).filter((f) => f.includes(".bak-"))).toHaveLength(1);
  });

  test("a failed rename removes the temp file", async () => {
    const { CONFIG_SET_KEYS, configSetWith, REAL_CONFIG_FILES } = await loadConfigModule();
    const w = world();
    const before = readFileSync(w.file, "utf8");
    const err: string[] = [];
    const code = await configSetWith(CONFIG_SET_KEYS, args, await deps(w, err), {
      ...REAL_CONFIG_FILES,
      rename: () => {
        throw new Error("busy");
      },
    });
    expect(code).toBe(1);
    expect(err.join("")).toContain("devd config set: rename: busy");
    expect(readFileSync(w.file, "utf8")).toBe(before);
    expect(files(w.dir).some((f) => f.includes(".tmp-"))).toBe(false);
  });

  test("a failed tell keeps the change, warns once and exits 1", async () => {
    const { CONFIG_SET_KEYS, configSetWith, REAL_CONFIG_FILES } = await loadConfigModule();
    const w = world();
    const err: string[] = [];
    const code = await configSetWith(CONFIG_SET_KEYS, args, await deps(w, err), {
      ...REAL_CONFIG_FILES,
      // After the rename, the store has no messages table to take the tell.
      rename: (from, to) => {
        REAL_CONFIG_FILES.rename(from, to);
        const db = new Database(join(w.dir, "devd.db"));
        db.run("DROP TABLE messages");
        db.close();
      },
    });
    expect(code).toBe(1);
    expect(JSON.parse(readFileSync(w.file, "utf8")).projects.devd.tracker_project).toBe("z");
    expect(err.filter((l) => l.includes("devd config set: warning: tell:"))).toHaveLength(1);
    expect(err.some((l) => l.includes("warning: log:"))).toBe(false);
  });

  test("a failed log keeps the change, warns once and exits 1", async () => {
    const { CONFIG_SET_KEYS, configSetWith } = await loadConfigModule();
    const w = world();
    // A directory in place of the log file makes the log append fail after the rename.
    // Opening the store in `world` has made a log file already: it goes first.
    rmSync(join(w.dir, "devd.log"), { force: true });
    mkdirSync(join(w.dir, "devd.log"));
    const err: string[] = [];
    const code = await configSetWith(CONFIG_SET_KEYS, args, await deps(w, err));
    expect(code).toBe(1);
    expect(JSON.parse(readFileSync(w.file, "utf8")).projects.devd.tracker_project).toBe("z");
    expect(err.filter((l) => l.includes("devd config set: warning: log:"))).toHaveLength(1);
  });
});

describe("machines.<name>.keep_until", () => {
  const ssh = { host: "h", user: "u", key: "/k" };
  const machines = { hq: { slots: 4 }, w1: { slots: 1, ssh } };
  const keep = (w: ReturnType<typeof world>) =>
    JSON.parse(readFileSync(w.file, "utf8")).machines.w1.keep_until;
  const at = (ms: number) => new Date(clock.now() + ms).toISOString();
  const HOUR = 3_600_000;

  test("4 hours ahead is set with a backup and a log line", async () => {
    const w = world({ machines });
    const old = readFileSync(w.file, "utf8");
    const when = at(4 * HOUR);
    const r = await set(w, ["machines.w1.keep_until", when]);
    expect(r).toEqual({
      code: 0,
      out: `set machines.w1.keep_until: unset -> "${when}"\n`,
      err: "",
    });
    expect(keep(w)).toBe(when);
    const baks = files(w.dir).filter((f) => f.startsWith("config.json.bak-"));
    expect(baks).toHaveLength(1);
    expect(readFileSync(join(w.dir, baks[0] ?? ""), "utf8")).toBe(old);
    expect(logText(w)).toContain("config set machines.w1.keep_until: unset ->");
  });

  test("more than 4 hours ahead is refused, naming the limit, and the file stays", async () => {
    const w = world({ machines });
    const before = snapshot(w);
    const r = await set(w, ["machines.w1.keep_until", at(4 * HOUR + 60_000)]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("at most 4 hours after now");
    expect(snapshot(w)).toEqual(before);
  });

  test("a value that is not a time is refused; a past time is accepted", async () => {
    const w = world({ machines });
    const before = snapshot(w);
    for (const bad of ["maybe", "true", "tomorrow", "2026-13-45T99:00:00Z", "12345"]) {
      const r = await set(w, ["machines.w1.keep_until", bad]);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("ISO-8601 UTC time");
    }
    expect(snapshot(w)).toEqual(before);
    const past = at(-HOUR);
    expect((await set(w, ["machines.w1.keep_until", past])).code).toBe(0);
    expect(keep(w)).toBe(past);
  });

  test("keep_running is no longer settable and the refusal names keep_until", async () => {
    const w = world({ machines });
    const before = snapshot(w);
    const r = await set(w, ["machines.w1.keep_running", "true"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("machines.w1.keep_until");
    expect(snapshot(w)).toEqual(before);
  });

  test("an unlisted name is refused", async () => {
    const w = world({ machines });
    const before = snapshot(w);
    const r = await set(w, ["machines.nope.keep_until", at(HOUR)]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("no machine named nope; allowed: hq, w1");
    expect(snapshot(w)).toEqual(before);
  });
});

describe("machines.<name>.engineers", () => {
  const ssh = { host: "h", user: "u", key: "/k" };
  const machines = { hq: { slots: 4 }, w1: { slots: 1, ssh }, w2: { slots: 1, ssh } };

  test("false is set with a backup, a log line and one tell; true restores it", async () => {
    const w = world({ machines });
    const old = readFileSync(w.file, "utf8");
    const r = await set(w, ["machines.w1.engineers", "false"]);
    expect(r).toEqual({
      code: 0,
      out: "set machines.w1.engineers: unset -> false\n",
      err: "",
    });
    expect(JSON.parse(readFileSync(w.file, "utf8")).machines.w1.engineers).toBe(false);
    const baks = files(w.dir).filter((f) => f.startsWith("config.json.bak-"));
    expect(baks).toHaveLength(1);
    expect(readFileSync(join(w.dir, baks[0] ?? ""), "utf8")).toBe(old);
    expect(logText(w)).toContain("config set machines.w1.engineers: unset -> false");
    expect(messages(w)).toHaveLength(1);

    const back = await set(w, ["machines.w1.engineers", "true"]);
    expect(back.code).toBe(0);
    expect(JSON.parse(readFileSync(w.file, "utf8")).machines.w1.engineers).toBe(true);
  });

  test("a name not in the config is refused and the message names the machines", async () => {
    const w = world({ machines });
    const before = snapshot(w);
    const r = await set(w, ["machines.nope.engineers", "false"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("no machine named nope; allowed: hq, w1, w2");
    expect(snapshot(w)).toEqual(before);
  });

  test("true on hq is refused; false on hq is allowed", async () => {
    const w = world({ machines });
    const before = snapshot(w);
    const r = await set(w, ["machines.hq.engineers", "true"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("cannot be true on hq");
    expect(snapshot(w)).toEqual(before);
    expect((await set(w, ["machines.hq.engineers", "false"])).code).toBe(0);
  });

  test("after config set false, spawn placement sends the card to the other worker", async () => {
    const w = world({
      machines: {
        w1: { slots: 1, ssh, repos: { devd: ["/r"] } },
        w2: { slots: 1, ssh, repos: { devd: ["/r"] } },
      },
    });
    expect((await set(w, ["machines.w1.engineers", "false"])).code).toBe(0);
    const loaded = loadConfig(w.file);
    if (!loaded.ok) throw new Error("config");
    const opened = Store.open(join(w.dir, "devd.db"), clock);
    if (!opened.ok) throw new Error("store");
    try {
      const deps = { store: opened.value, machines: loaded.value.machines, worker: fakeWorker([]) };
      const res = placementOf({ project: "devd" }, deps, new Set(["w1", "w2"]));
      expect(res.ok && res.value.machine).toBe("w2");
    } finally {
      opened.value.close();
    }
  });
});

describe("rank.keys", () => {
  const keysOf = (w: World) => JSON.parse(readFileSync(w.file, "utf8")).rank?.keys;

  test("an EM sets it from a comma list, and an omitted key is accepted", async () => {
    const w = world();
    const r = await set(w, ["rank.keys", "bug,milestone,priority"], EM);
    expect(r.code).toBe(0);
    expect(keysOf(w)).toEqual(["bug", "milestone", "priority"]);
    expect(loadConfig(w.file).ok).toBe(true);
  });

  const bad: [string, string][] = [
    ["an unknown key", "bug,speed"],
    ["a duplicate", "bug,bug"],
    ["an empty list", ""],
  ];
  for (const [name, value] of bad) {
    test(`${name} is refused and the config is unchanged`, async () => {
      const w = world();
      const before = snapshot(w);
      const r = await set(w, ["rank.keys", value], EM);
      expect(r.code).not.toBe(0);
      expect(snapshot(w)).toEqual(before);
    });
  }

  const others: [string, Record<string, string>][] = [
    ["an Engineer", { DEVD_ROLE: "engineer" }],
    ["a TL", TL],
    ["an absent role", {}],
    ["an unrecognized role", { DEVD_ROLE: "wizard" }],
  ];
  for (const [name, env] of others) {
    test(`${name} is refused and the config is unchanged`, async () => {
      const w = world();
      const before = snapshot(w);
      const r = await set(w, ["rank.keys", "age"], env);
      expect(r.code).not.toBe(0);
      expect(snapshot(w)).toEqual(before);
    });
  }

  describe("verify targeted keys", () => {
    function repoWorld() {
      const w = world();
      mkdirSync(join(w.repo, ".devd"));
      const file = join(w.repo, ".devd", "config.json");
      writeFileSync(file, JSON.stringify({ lint: ["l"], test: ["t"], test_report: "r.xml" }));
      return { w, file, before: readFileSync(file, "utf8") };
    }
    const setKey = (w: World, key: string, value: string) =>
      set(w, ["--project", "devd", key, value]);

    test("targeted_cmd with {files} is written; without it is refused", async () => {
      const { w, file, before } = repoWorld();
      const bad = await setKey(w, "verify.targeted_cmd", "bun test");
      expect(bad.code).toBe(2);
      expect(bad.err).toContain("arguments are split without shell expansion");
      expect(bad.err).toContain("env VAR=x bun test {files}");
      expect(readFileSync(file, "utf8")).toBe(before);
      const good = await setKey(w, "verify.targeted_cmd", "bun test {files}");
      expect(good.code).toBe(0);
      expect(JSON.parse(readFileSync(file, "utf8")).verify.targeted_cmd).toBe("bun test {files}");
    });

    test("test_globs accepts a valid array and refuses each bad value", async () => {
      const { w, file, before } = repoWorld();
      const bad = [
        "not json",
        "[]",
        '"test/*.ts"',
        '{"a":1}',
        "[1]",
        '[""]',
        '["/abs/*.ts"]',
        '["../x/*.ts"]',
        '["a/../b"]',
      ];
      for (const value of bad) {
        const r = await setKey(w, "verify.test_globs", value);
        expect([value, r.code]).toEqual([value, 2]);
        expect(readFileSync(file, "utf8")).toBe(before);
      }
      const good = await setKey(w, "verify.test_globs", '["test/**/*.test.ts","spec/*.ts"]');
      expect(good.code).toBe(0);
      expect(JSON.parse(readFileSync(file, "utf8")).verify.test_globs).toEqual([
        "test/**/*.test.ts",
        "spec/*.ts",
      ]);
    });
  });
});

describe("em.timezone and the quiet hours", () => {
  test("a zone is written under em", async () => {
    const w = world();
    const r = await set(w, ["em.timezone", "Asia/Kolkata"], EM);
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(w.file, "utf8")).em).toEqual({ timezone: "Asia/Kolkata" });
  });

  test.each([
    ["em.timezone", "Not/AZone"],
    ["em.quiet_start", "7:00"],
  ])("%s %s exits non-zero and leaves the file", async (key, value) => {
    const w = world();
    const before = readFileSync(w.file, "utf8");
    const r = await set(w, [key, value], EM);
    expect(r.code).not.toBe(0);
    expect(readFileSync(w.file, "utf8")).toBe(before);
  });
});

test("spec.rounds validates and repairs only the selected scope", async () => {
  for (const project of [false, true]) {
    const w = world(
      project
        ? { projects: { devd: { repo: tempDir(), spec: { rounds: 0 } } } }
        : { spec: { rounds: 0 } },
    );
    const before = readFileSync(w.file, "utf8");
    const unrelated = await set(w, ["tick.interval_seconds", "10"]);
    expect(unrelated.code).not.toBe(0);
    expect(unrelated.err).toContain("spec.rounds");
    expect(readFileSync(w.file, "utf8")).toBe(before);
    const args = project ? ["--project", "devd", "spec.rounds"] : ["spec.rounds"];
    for (const value of ["0", "11", "2.5", "abc"]) {
      expect((await set(w, [...args, value])).code).not.toBe(0);
      expect(readFileSync(w.file, "utf8")).toBe(before);
    }
    expect((await set(w, [...args, "4"])).code).toBe(0);
    const config = JSON.parse(readFileSync(w.file, "utf8"));
    expect(project ? config.projects.devd.spec.rounds : config.spec.rounds).toBe(4);
  }
  const w = world({
    spec: { rounds: 0 },
    projects: { devd: { repo: tempDir(), spec: { rounds: 11 } } },
  });
  const before = readFileSync(w.file, "utf8");
  const result = await set(w, ["spec.rounds", "4"]);
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("spec.rounds");
  expect(readFileSync(w.file, "utf8")).toBe(before);
});

test("spec.rounds rejects invalid values on a valid file and preserves other settings", async () => {
  const repo = tempDir();
  const w = world({
    tick: { interval_seconds: 17 },
    spec: { rounds: 3 },
    projects: { devd: { repo, tracker_project: "Tracker", spec: { rounds: 5 } } },
  });
  const before = readFileSync(w.file, "utf8");
  for (const value of ["0", "11", "2.5", "abc"]) {
    const result = await set(w, ["spec.rounds", value]);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("spec.rounds");
    expect(readFileSync(w.file, "utf8")).toBe(before);
  }
  expect((await set(w, ["spec.rounds", "4"])).code).toBe(0);
  const config = JSON.parse(readFileSync(w.file, "utf8"));
  expect(config).toEqual({
    tick: { interval_seconds: 17 },
    spec: { rounds: 4 },
    projects: { devd: { repo, tracker_project: "Tracker", spec: { rounds: 5 } } },
  });
});

test("spec.rounds repair refuses other invalid values in either scope", async () => {
  const repo = tempDir();
  for (const [config, args, key] of [
    [
      { spec: { rounds: 0 }, projects: { devd: { repo, spec: { rounds: 11 } } } },
      ["spec.rounds", "4"],
      "projects.devd.spec.rounds",
    ],
    [
      { spec: { rounds: 0 }, projects: { devd: { repo, spec: { rounds: 11 } } } },
      ["--project", "devd", "spec.rounds", "4"],
      "spec.rounds",
    ],
    [
      { spec: { rounds: 0 }, tick: { interval_seconds: 0 } },
      ["spec.rounds", "4"],
      "tick.interval_seconds",
    ],
  ] satisfies [object, string[], string][]) {
    const w = world(config);
    const before = readFileSync(w.file, "utf8");
    const result = await set(w, args);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain(key);
    expect(readFileSync(w.file, "utf8")).toBe(before);
  }
});

test("spec.rounds repair preserves unrelated machine and project settings", async () => {
  const repo = tempDir();
  for (const project of [false, true]) {
    const config = {
      tick: { interval_seconds: 17 },
      spec: { rounds: project ? 3 : 0 },
      projects: { devd: { repo, tracker_project: "Tracker", spec: { rounds: project ? 11 : 5 } } },
    };
    const w = world(config);
    const args = project ? ["--project", "devd", "spec.rounds", "4"] : ["spec.rounds", "4"];
    expect((await set(w, args)).code).toBe(0);
    expect(JSON.parse(readFileSync(w.file, "utf8"))).toEqual({
      ...config,
      spec: { rounds: project ? 3 : 4 },
      projects: { devd: { ...config.projects.devd, spec: { rounds: project ? 4 : 5 } } },
    });
  }
});

test("an inherently project-scoped config write uses the session project", async () => {
  const w = world({ projects: { p: { repo: "/p" }, q: { repo: "/q" } } });
  const store = Store.open(join(w.dir, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  store.value.insertSession({
    session_id: "tl-p",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/p",
    status: "running",
    started_at: 2,
  });
  store.value.setSessionSecretHash("tl-p", hashSessionSecret("test-secret"));
  store.value.close();
  const result = await set(w, ["tracker_project", "project-p"], {
    DEVD_ROLE: "tl",
    DEVD_SESSION_ID: "tl-p",
    DEVD_SESSION_SECRET: "test-secret",
  });
  expect(result).toMatchObject({ code: 0, err: "" });
  const config = loadConfig(w.file);
  expect(config.ok).toBe(true);
  if (!config.ok) throw new Error("config");
  expect(config.value.projects?.p?.tracker_project).toBe("project-p");
  expect(config.value.projects?.q?.tracker_project).toBeUndefined();
});

test("a tech lead can set its own policy and an engineering manager can set another lead’s", async () => {
  const w = world({
    projects: { p: { repo: "/p" }, q: { repo: "/q" } },
    model_registry: [{ alias: "sonnet", provider: "anthropic", model: "claude-sonnet-5-5" }],
  });
  const policy = { engineer: "sonnet", verifier: "sonnet", reviewers: { default: ["sonnet"] } };
  const value = JSON.stringify(policy);
  const store = Store.open(join(w.dir, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  store.value.insertSession({
    session_id: "tl-p",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/p",
    status: "running",
    started_at: 2,
  });
  store.value.setSessionSecretHash("tl-p", hashSessionSecret("test-secret"));
  store.value.setSessionSecretHash(SID, hashSessionSecret("test-secret"));
  store.value.close();
  const lead = {
    DEVD_ROLE: "tl",
    DEVD_SESSION_ID: "tl-p",
    DEVD_SESSION_SECRET: "test-secret",
  };
  expect((await set(w, ["lead_policy", value], lead)).code).toBe(0);
  const before = snapshot(w);
  expect((await set(w, ["--project", "q", "lead_policy", value], lead)).err).toContain(
    "only the assigned tech lead or engineering manager",
  );
  expect((await set(w, ["--project", "p", "lead_policy", value], TL)).code).not.toBe(0);
  const bad = JSON.stringify({ ...policy, engineer: "unknown" });
  expect((await set(w, ["lead_policy", bad], lead)).code).not.toBe(0);
  expect(snapshot(w)).toEqual(before);
  expect((await set(w, ["--project", "q", "lead_policy", value], EM)).code).toBe(0);
  expect((await set(w, ["lead_policy", "null"], lead)).code).toBe(0);
  const config = loadConfig(w.file);
  if (!config.ok) throw new Error("config");
  expect(config.value.projects?.p?.lead_policy).toBeNull();
  expect(config.value.projects?.q?.lead_policy).toEqual(policy);
});

describe("config writes serialize with automatic admission", () => {
  test("planning reads the config after acquiring the policy lock", async () => {
    const w = world({ tick: { auto_spawn: true } });
    const held = await acquireLock(
      join(w.dir, "locks", "policy.lock"),
      { timeoutMs: 0 },
      { clock },
    );
    if (!held.ok) throw new Error("could not hold test lock");
    const cancel = clock.timer(100, () => {
      const current = JSON.parse(readFileSync(w.file, "utf8"));
      writeFileSync(w.file, JSON.stringify({ ...current, tick: { auto_spawn: false } }));
      held.value.release();
    });
    try {
      const result = await set(w, ["blocked.after_min", "20"]);
      expect(result.code).toBe(0);
      const changed = JSON.parse(readFileSync(w.file, "utf8"));
      expect(changed.tick.auto_spawn).toBe(false);
      expect(changed.blocked.after_min).toBe(20);
      const backups = files(w.dir).filter((f) => f.startsWith("config.json.bak-"));
      expect(backups).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(w.dir, backups[0] ?? ""), "utf8")).tick.auto_spawn).toBe(
        false,
      );
    } finally {
      cancel();
      held.value.release();
    }
  });
  test("a held policy lock refuses after five seconds without a config write", async () => {
    const w = world({ tick: { auto_spawn: true } });
    const before = snapshot(w);
    const held = await acquireLock(
      join(w.dir, "locks", "policy.lock"),
      { timeoutMs: 0 },
      { clock },
    );
    if (!held.ok) throw new Error("could not hold test lock");
    const start = clock.now();
    try {
      const result = await set(w, ["tick.auto_spawn", "false"]);
      expect(result.code).toBe(1);
      expect(result.err).toContain("gave up after 5000 ms");
      expect(clock.now() - start).toBe(5_000);
      expect(snapshot(w)).toEqual(before);
    } finally {
      held.value.release();
    }
    expect((await set(w, ["tick.auto_spawn", "false"])).code).toBe(0);
  });
});

describe("answerer_shadow", () => {
  test("a TL sets it and the file parses; an empty projects list is refused", async () => {
    const w = world();
    const r = await set(w, ["answerer_shadow", '{"model":"sonnet","projects":["devd"]}']);
    expect(r.code).toBe(0);
    const c = loadConfig(w.file);
    expect(c.ok && c.value.answerer_shadow).toEqual({
      model: "sonnet",
      projects: ["devd"],
      daily_cap: 50,
    });
    const before = snapshot(w);
    expect((await set(w, ["answerer_shadow", '{"model":"sonnet","projects":[]}'])).code).not.toBe(
      0,
    );
    expect(snapshot(w)).toEqual(before);
  });
});

describe("repos and staging_signin keys", () => {
  const ssh = { host: "h", user: "u", key: "/k" };
  const machines = { hq: { slots: 4 }, w1: { slots: 1, ssh } };
  const read = (w: World) => loadConfig(w.file);
  const cases: [string, string, unknown][] = [
    ["machines.w1.repos", '{"devd":["/srv/devd"]}', { devd: ["/srv/devd"] }],
    ["projects.devd.repos", '{"web":{"path":"/srv/web"}}', { web: { path: "/srv/web" } }],
    [
      "staging_signin",
      '{"secret_project":"p","bases":["a@example.com"]}',
      { secret_project: "p", bases: ["a@example.com"] },
    ],
  ];
  for (const [key, text, value] of cases) {
    test(`${key}: a valid value is written and read back`, async () => {
      const w = world({ machines });
      // A fake transport: the push to w1 reads an absent file and never reaches real ssh.
      const r = await run(["config", "set", key, text], {
        home: w.home,
        clock,
        env: TL,
        transport: { exec: async () => ran(0) },
      });
      expect(r.code).toBe(0);
      const c = read(w);
      if (!c.ok) throw new Error("load");
      const at: Record<string, unknown> = {
        "machines.w1.repos": c.value.machines?.w1?.repos,
        "projects.devd.repos": c.value.projects?.devd?.repos,
        staging_signin: c.value.staging_signin,
      };
      expect(at[key]).toEqual(value);
    });
  }

  test("invalid values are refused and the file is unchanged", async () => {
    const w = world({ machines });
    const before = snapshot(w);
    const bad: [string, string][] = [
      ["machines.w1.repos", "[1]"],
      ["projects.devd.repos", '{"web":{}}'],
      ["staging_signin", '{"secret_project":"p","bases":[]}'],
      ["projects.nope.repos", '{"web":{"path":"/x"}}'],
    ];
    for (const [key, text] of bad) {
      expect((await set(w, [key, text])).code).not.toBe(0);
      expect(snapshot(w)).toEqual(before);
    }
  });

  test("a repos key equal to the project name with another path is refused", async () => {
    const w = world({ machines });
    const before = snapshot(w);
    const r = await set(w, ["projects.devd.repos", '{"devd":{"path":"/elsewhere"}}']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("repository key devd already names a different checkout");
    expect(snapshot(w)).toEqual(before);
  });
});
