import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
// A namespace import loads on a commit without review_tool, so the test fails by assertion there.
import * as configModule from "../../../src/core/config.ts";
import {
  type Config,
  type Connection,
  describeConfigError,
  gateCheck,
  loadConfig,
  loadRepoConfig,
  versionUrl,
} from "../../../src/core/config.ts";
import { tempDir } from "../../helpers/tmp.ts";

function write(json: unknown): string {
  const path = join(tempDir(), "config.json");
  writeFileSync(path, typeof json === "string" ? json : JSON.stringify(json));
  return path;
}

const personal = {
  kind: "linear",
  workspace: "personal",
  team: "MOX",
  api_key_env: "LINEAR_API_KEY",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;

const valid = {
  db_path: "/var/lib/devd/devd.db",
  connections: { personal },
  projects: {
    sandbox: { repo: "/hq/example-handle2/sandbox", connection: "personal" },
  },
} satisfies Config;

describe("watchdog idle keys", () => {
  const parse = (watchdog: unknown) => configModule.Config.safeParse({ ...valid, watchdog });
  test("nudge_minutes and idle_repeat_limit take positive integers", () => {
    expect(parse({ nudge_minutes: 5, idle_repeat_limit: 3 }).success).toBe(true);
    expect(parse({ idle_repeat_limit: 1 }).success).toBe(true);
  });
  test.each([0, -1, 1.5, "5"])("refuses %p and names the key", (bad) => {
    for (const key of ["nudge_minutes", "idle_repeat_limit"]) {
      const r = parse({ [key]: bad });
      expect(r.success).toBe(false);
      expect(JSON.stringify(r.error?.issues)).toContain(key);
    }
  });
});

describe("review_tool", () => {
  test("accepts claude and codex, refuses anything else", () => {
    expect(configModule.Config.safeParse({ ...valid, review_tool: "claude" }).success).toBe(true);
    expect(configModule.Config.safeParse({ ...valid, review_tool: "codex" }).success).toBe(true);
    expect(configModule.Config.safeParse({ ...valid, review_tool: "gpt" }).success).toBe(false);
  });

  test("reviewToolOf defaults to claude", () => {
    expect(configModule.reviewToolOf?.({})).toBe("claude");
    expect(configModule.reviewToolOf?.({ review_tool: "codex" })).toBe("codex");
  });
});

describe("interactive Engineer runner settings", () => {
  test("accepts a host-local Codex home and rejects relative and credential fields", () => {
    const home = "/var/lib/devd/codex";
    expect(loadConfig(write({ ...valid, engineer_runners: { codex: { home } } }))).toMatchObject({
      ok: true,
      value: { engineer_runners: { codex: { home } } },
    });
    for (const codex of [{ home: "~/.codex" }, { home, api_key: "example" }]) {
      expect(loadConfig(write({ ...valid, engineer_runners: { codex } })).ok).toBe(false);
    }
  });
});

/** The threshold the loader fills in when the file has no `memory_low_percent`. */
const LOW = { memory_low_percent: 10 };

describe("config loader", () => {
  test("a valid file loads", () => {
    expect(loadConfig(write(valid))).toEqual({ ok: true, value: { ...valid, ...LOW } });
  });

  test("current_milestone accepts any text and refuses an empty string", () => {
    const project = (current_milestone: string) => ({
      projects: { sandbox: { ...valid.projects.sandbox, current_milestone } },
    });
    const name = "M3. The EM runs the TLs";
    const good = loadConfig(write({ ...valid, ...project(name) }));
    expect(good.ok && good.value.projects?.sandbox?.current_milestone).toBe(name);
    const bad = loadConfig(write({ ...valid, ...project("") }));
    expect(!bad.ok && bad.error.kind === "invalid" && bad.error.problems.map((p) => p.key)).toEqual(
      ["projects.sandbox.current_milestone"],
    );
  });

  test("inbox.wait_minutes accepts 0 and 50, gives 0 when missing and refuses the rest", () => {
    for (const n of [0, 50]) {
      const good = loadConfig(write({ inbox: { wait_minutes: n } }));
      expect(good.ok && good.value.inbox?.wait_minutes).toBe(n);
    }
    const missing = loadConfig(write({ inbox: {} }));
    expect(missing.ok && missing.value.inbox?.wait_minutes).toBe(0);
    for (const bad of [-1, 0.5, "x"]) {
      const res = loadConfig(write({ inbox: { wait_minutes: bad } }));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(describeConfigError(res.error)).toContain("inbox.wait_minutes");
    }
  });

  test("tick.stuck_after_minutes accepts 5, defaults to 60 and refuses 0", async () => {
    const mod = await import("../../../src/core/config.ts");
    const tickStuckAfterMinutes = mod.tickStuckAfterMinutes;
    expect(tickStuckAfterMinutes).toBeDefined();
    const five = loadConfig(write({ tick: { stuck_after_minutes: 5 } }));
    expect(five.ok && tickStuckAfterMinutes(five.value)).toBe(5);
    expect(tickStuckAfterMinutes({})).toBe(60);
    const zero = loadConfig(write({ tick: { stuck_after_minutes: 0 } }));
    expect(
      !zero.ok && zero.error.kind === "invalid" && zero.error.problems.map((p) => p.key),
    ).toEqual(["tick.stuck_after_minutes"]);
  });

  test("tick.auto_spawn accepts a boolean and refuses other types", () => {
    for (const auto_spawn of [true, false])
      expect(loadConfig(write({ tick: { auto_spawn } }))).toEqual({
        ok: true,
        value: { tick: { auto_spawn }, ...LOW },
      });
    for (const auto_spawn of ["true", 1, null]) {
      const bad = loadConfig(write({ tick: { auto_spawn } }));
      expect(
        !bad.ok && bad.error.kind === "invalid" && bad.error.problems.map((p) => p.key),
      ).toEqual(["tick.auto_spawn"]);
    }
  });

  test("tick.groom_max_concurrent accepts a positive integer and refuses 0, -1 and 1.5", () => {
    const two = loadConfig(write({ tick: { groom_max_concurrent: 2 } }));
    expect(two.ok && two.value.tick?.groom_max_concurrent).toBe(2);
    for (const groom_max_concurrent of [0, -1, 1.5]) {
      const bad = loadConfig(write({ tick: { groom_max_concurrent } }));
      expect(
        !bad.ok && bad.error.kind === "invalid" && bad.error.problems.map((p) => p.key),
      ).toEqual(["tick.groom_max_concurrent"]);
    }
  });

  test("review_model accepts a name and latest, and refuses an empty string", () => {
    for (const review_model of ["other-model", "latest"]) {
      expect(loadConfig(write({ review_model }))).toEqual({
        ok: true,
        value: { review_model, ...LOW },
      });
    }
    const res = loadConfig(write({ review_model: "" }));
    expect(!res.ok && res.error.kind === "invalid" && res.error.problems.map((p) => p.key)).toEqual(
      ["review_model"],
    );
  });

  test("a missing file is an empty config", () => {
    expect(loadConfig(join(tempDir(), "absent.json"))).toEqual({ ok: true, value: { ...LOW } });
  });

  test("an unknown key is refused with an error naming the key", () => {
    const path = write({
      ...valid,
      projects: { sandbox: { ...valid.projects.sandbox, branchh: "main" } },
    });
    const res = loadConfig(path);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toEqual({
      kind: "invalid",
      path,
      problems: [{ key: "projects.sandbox.branchh", message: "unknown key" }],
    });
    expect(describeConfigError(res.error)).toContain("projects.sandbox.branchh: unknown key");
  });

  test("an unknown top-level key is refused with its name", () => {
    const res = loadConfig(write({ colour: "blue" }));
    expect(!res.ok && describeConfigError(res.error)).toContain("colour: unknown key");
  });

  test("a wrong type is refused with an error naming the key", () => {
    const res = loadConfig(write({ ...valid, db_path: 42 }));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("invalid");
    const text = describeConfigError(res.error);
    expect(text).toContain("db_path:");
    expect(text).toMatch(/expected string/i);
  });

  test("text that is not JSON is a typed error", () => {
    const res = loadConfig(write("{ nope"));
    expect(!res.ok && res.error.kind).toBe("not-json");
  });

  test("a connection without an API key variable is refused, naming the key", () => {
    const { api_key_env: _, ...guest } = personal;
    const res = loadConfig(
      write({
        connections: { "acmeco-alpha": { ...guest, workspace: "acmeco-alpha" } },
        projects: { alpha: { repo: "/hq/example-handle2/alpha", connection: "acmeco-alpha" } },
      }),
    );
    expect(!res.ok && describeConfigError(res.error)).toContain(
      "connections.acmeco-alpha.api_key_env: a connection needs the name of the environment variable that holds its API key",
    );
  });

  test("a connection without its team's four state names is refused", () => {
    const { done: _, ...states } = personal.states;
    const res = loadConfig(write({ connections: { personal: { ...personal, states } } }));
    expect(!res.ok && describeConfigError(res.error)).toContain(
      "connections.personal.states.done:",
    );
  });

  test("a config with only the four state keys loads, and backlog is optional", () => {
    const four = loadConfig(write({ connections: { personal } }));
    expect(four.ok && four.value.connections?.personal?.states).toEqual(personal.states);
    const named = loadConfig(
      write({
        connections: {
          personal: { ...personal, states: { ...personal.states, backlog: "Icebox" } },
        },
      }),
    );
    expect(named.ok && named.value.connections?.personal?.states.backlog).toBe("Icebox");
    const empty = loadConfig(
      write({
        connections: { personal: { ...personal, states: { ...personal.states, backlog: "" } } },
      }),
    );
    expect(!empty.ok && describeConfigError(empty.error)).toContain(
      "connections.personal.states.backlog",
    );
  });

  test("states.canceled is optional and must not be empty", () => {
    const withState = (canceled: string) =>
      loadConfig(
        write({
          connections: { personal: { ...personal, states: { ...personal.states, canceled } } },
        }),
      );
    const named = withState("Canceled");
    expect(named.ok && named.value.connections?.personal?.states.canceled).toBe("Canceled");
    const bare = loadConfig(write({ connections: { personal } }));
    expect(bare.ok && bare.value.connections?.personal?.states.canceled).toBeUndefined();
    const empty = withState("");
    expect(!empty.ok && describeConfigError(empty.error)).toContain(
      "connections.personal.states.canceled",
    );
  });

  test("a project that names an unknown connection is refused", () => {
    const res = loadConfig(
      write({ ...valid, projects: { sandbox: { repo: "/hq/r", connection: "nope" } } }),
    );
    expect(!res.ok && describeConfigError(res.error)).toContain(
      'projects.sandbox.connection: no connection named "nope"',
    );
  });
});

describe("repo config: ship settings", () => {
  const repo = { lint: ["true"], test: ["true"], test_report: "junit.xml" };

  test("ship_mode defaults to pr and ship_checks to an empty list", () => {
    const res = loadRepoConfig(write(repo));
    expect(res.ok && { mode: res.value.ship_mode, checks: res.value.ship_checks }).toEqual({
      mode: "pr",
      checks: [],
    });
  });

  test("direct and a list of check names load", () => {
    const res = loadRepoConfig(
      write({ ...repo, ship_mode: "direct", ship_checks: ["build", "test"] }),
    );
    expect(res.ok && { mode: res.value.ship_mode, checks: res.value.ship_checks }).toEqual({
      mode: "direct",
      checks: ["build", "test"],
    });
  });

  test("an unknown ship_mode is refused, naming the key", () => {
    const res = loadRepoConfig(write({ ...repo, ship_mode: "push" }));
    const text = !res.ok && describeConfigError(res.error);
    expect(text).toContain("ship_mode:");
    // A known key with a wrong value, not an unknown key.
    expect(text).not.toContain("unknown key");
  });
});

describe("repo config: pmv_environment", () => {
  const repo = { lint: ["true"], test: ["true"], test_report: "junit.xml" };
  const env = { name: "staging", base_url: "https://s.example.test", version_path: "/version" };
  const load = (pmv_environment: unknown) => loadRepoConfig(write({ ...repo, pmv_environment }));

  test("the installed kind loads; a false flag or an extra key is refused by name", () => {
    const ok = load({ name: "hq", installed: true });
    expect(ok.ok && ok.value.pmv_environment).toEqual({ name: "hq", installed: true });
    for (const bad of [
      { name: "hq", installed: false },
      { name: "hq", installed: true, base_url: "https://x" },
    ]) {
      const res = load(bad);
      expect(!res.ok && describeConfigError(res.error)).toContain("pmv_environment");
    }
    expect(load(env).ok).toBe(true);
  });

  test("an installed environment has no version URL", () => {
    expect(versionUrl({ name: "hq", installed: true })).toBeNull();
  });

  test("a config without it still loads", () => {
    const res = loadRepoConfig(write(repo));
    expect(res.ok && res.value.pmv_environment).toBeUndefined();
  });

  test("the version URL is the origin plus the path, with no double slash", () => {
    const res = load({ ...env, base_url: "http://h:8099/", version_path: "/version" });
    const e = res.ok ? res.value.pmv_environment : undefined;
    expect(e && "base_url" in e && e.base_url).toBe("http://h:8099");
    expect(e && versionUrl(e)).toBe("http://h:8099/version");
    expect(versionUrl({ name: "n", base_url: "http://h" })).toBeNull();
  });

  test.each([
    ["a non-URL base_url", { ...env, base_url: "not a url" }],
    ["an ftp URL", { ...env, base_url: "ftp://h" }],
    ["a file URL", { ...env, base_url: "file:///tmp" }],
    ["credentials", { ...env, base_url: "https://user:pw@h" }],
    ["a path", { ...env, base_url: "https://h/app" }],
    ["a path that folds to /", { ...env, base_url: "https://h/app/.." }],
    ["a backslash path", { ...env, base_url: "https://h\\app\\.." }],
    ["a query", { ...env, base_url: "https://h/?a=1" }],
    ["a fragment", { ...env, base_url: "https://h/#x" }],
    ["a version_path without a leading slash", { ...env, version_path: "version" }],
    ["a version_path with ?", { ...env, version_path: "/v?x=1" }],
    ["a version_path with #", { ...env, version_path: "/v#x" }],
    ["an extra key", { ...env, token: "x" }],
  ])("%s is refused", (_name, value) => {
    expect(load(value).ok).toBe(false);
  });
});

describe("machines config", () => {
  const key = "/home/u/.ssh/id_ed25519";
  const worker = { slots: 2, ssh: { host: "vm-1", user: "dev", key } };
  const problemKeys = (json: unknown) => {
    const res = loadConfig(write(json));
    return !res.ok && res.error.kind === "invalid" ? res.error.problems.map((p) => p.key) : null;
  };

  test("a valid two-machine config loads", () => {
    const machines = {
      hq: { slots: 4 },
      vm1: {
        ...worker,
        provider: { kind: "gce", project: "p", zone: "z", instance: "i", account: "a@b.c" },
        repos: { devd: ["/home/dev/devd", "/home/dev/devd-2"] },
        power: "stopped",
      },
    } satisfies NonNullable<Config["machines"]>;
    const hq = { host: "hq.tail.net", user: "me", key: "~/.ssh/hq" };
    expect(loadConfig(write({ machines, hq }))).toEqual({
      ok: true,
      value: { machines, hq, ...LOW },
    });
  });

  test("each fault is refused with its key path", () => {
    expect(problemKeys({ machines: { vm1: { ...worker, slots: 0 } } })).toEqual([
      "machines.vm1.slots",
    ]);
    expect(problemKeys({ machines: { vm1: { slots: 1 } } })).toEqual(["machines.vm1.ssh"]);
    expect(problemKeys({ machines: { hq: { slots: 1, ssh: worker.ssh } } })).toEqual([
      "machines.hq.ssh",
    ]);
    expect(
      problemKeys({ machines: { vm1: { ...worker, ssh: { ...worker.ssh, key: "id_ed25519" } } } }),
    ).toEqual(["machines.vm1.ssh.key"]);
    expect(problemKeys({ hq: { host: "h", user: "u", key: "keys/x" } })).toEqual(["hq.key"]);
    expect(problemKeys({ machines: { vm1: { ...worker, slotz: 2 } } })).toEqual([
      "machines.vm1.slotz",
    ]);
    expect(
      problemKeys({ machines: { vm1: { ...worker, ssh: { ...worker.ssh, hots: "x" } } } }),
    ).toEqual(["machines.vm1.ssh.hots"]);
  });
});

describe("sweep config", () => {
  const problemKeys = (json: unknown) => {
    const res = loadConfig(write(json));
    return !res.ok && res.error.kind === "invalid" ? res.error.problems.map((p) => p.key) : null;
  };

  test("an idle_minutes of 20 loads and the key may be absent", () => {
    expect(loadConfig(write({ sweep: { idle_minutes: 20 } }))).toEqual({
      ok: true,
      value: { sweep: { idle_minutes: 20 }, ...LOW },
    });
    expect(loadConfig(write({})).ok).toBe(true);
  });

  test.each([0, -1, 2.5, "5"])("an idle_minutes of %p is refused by key name", (value) => {
    expect(problemKeys({ sweep: { idle_minutes: value } })).toEqual(["sweep.idle_minutes"]);
  });

  test.each([0.25, 0.5, 4])("a load_fraction of %p loads", (load_fraction) => {
    expect(loadConfig(write({ sweep: { load_fraction } })).ok).toBe(true);
  });

  test.each([0, 5, -1, "1"])("a load_fraction of %p is refused by key name", (value) => {
    expect(problemKeys({ sweep: { load_fraction: value } })).toEqual(["sweep.load_fraction"]);
  });
});

describe("repo config: verify.gate", () => {
  const repo = { lint: ["true"], test: ["true"], test_report: "junit.xml" };
  const cls = { unit_s: 15, integration_s: 130, total_s: 150, ceiling_s: 250 };
  const load = (gate: unknown) => loadRepoConfig(write({ ...repo, verify: { gate } }));
  const problem = (gate: unknown) => {
    const res = load(gate);
    return res.ok ? "" : describeConfigError(res.error);
  };

  test("classes with and without max_cores load", () => {
    expect(load([{ ...cls, max_cores: 4 }, cls]).ok).toBe(true);
    expect(loadRepoConfig(write(repo)).ok).toBe(true);
  });

  test("an empty list, a zero and a missing field are refused with the field path", () => {
    expect(problem([])).toContain("verify.gate");
    expect(problem([{ ...cls, ceiling_s: 0 }])).toContain("verify.gate.0.ceiling_s");
    const { unit_s: _, ...missing } = cls;
    expect(problem([cls, missing])).toContain("verify.gate.1.unit_s");
  });

  test("limits that disagree are refused with the field path", () => {
    expect(problem([{ ...cls, unit_s: 25 }])).toContain("verify.gate.0.total_s");
    expect(problem([{ ...cls, total_s: 300 }])).toContain("verify.gate.0.ceiling_s");
  });

  test("a duplicate max_cores and a second catch-all are refused", () => {
    expect(
      problem([
        { ...cls, max_cores: 4 },
        { ...cls, max_cores: 4 },
      ]),
    ).toContain("verify.gate.1.max_cores");
    expect(problem([cls, cls])).toContain("verify.gate.1");
  });
});

describe("sessions resume_rate config", () => {
  const rate = { min_gap_minutes: 1, per_hour: 2 };
  const problemKeys = (json: unknown) => {
    const res = loadConfig(write(json));
    return !res.ok && res.error.kind === "invalid" ? res.error.problems.map((p) => p.key) : null;
  };

  test("a TL and an EM take a resume_rate and resumeRate reads it", async () => {
    const mod = await import("../../../src/core/config.ts");
    const res = loadConfig(write({ sessions: { tl: { resume_rate: rate } } }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(mod.resumeRate?.(res.value, "tl")).toEqual({ minGapMinutes: 1, perHour: 2 });
    expect(mod.resumeRate?.(res.value, "em")).toEqual({ minGapMinutes: 5, perHour: 6 });
    expect(loadConfig(write({ sessions: { em: { resume_rate: rate } } })).ok).toBe(true);
  });

  test("an Engineer takes no resume_rate", () => {
    expect(problemKeys({ sessions: { engineer: { resume_rate: rate } } })).not.toBeNull();
  });

  test.each([
    { min_gap_minutes: 0, per_hour: 2 },
    { min_gap_minutes: 1, per_hour: 0 },
    { per_hour: 2 },
  ])("a resume_rate of %p is refused", (value) => {
    expect(problemKeys({ sessions: { tl: { resume_rate: value } } })).not.toBeNull();
  });

  test("owner_push.telegram_file is refused with one line that says the key was removed", () => {
    for (const f of ["/etc/push.json", "~/push.json", "", 5]) {
      const path = write({ owner_push: { telegram_file: f } });
      const res = loadConfig(path);
      expect(res.ok).toBe(false);
      if (!res.ok)
        expect(describeConfigError(res.error)).toBe(
          `${path}: owner_push.telegram_file: Telegram support was removed; delete this key`,
        );
    }
  });
});

describe("machines.<alias>.engineers", () => {
  test("a boolean loads and a string is refused naming the key", () => {
    const machines = (engineers: unknown) => ({
      ...valid,
      machines: { hq: { slots: 1, engineers } },
    });
    expect(loadConfig(write(machines(true))).ok).toBe(true);
    const res = loadConfig(write(machines("yes")));
    expect(!res.ok && res.error.kind === "invalid" && res.error.problems.map((p) => p.key)).toEqual(
      ["machines.hq.engineers"],
    );
  });
});

describe("maxEngineers", () => {
  test("a whole number of 1 or more loads, and a missing key loads", () => {
    const res = loadConfig(write({ ...valid, maxEngineers: 3 }));
    expect(res.ok && res.value.maxEngineers).toBe(3);
    const none = loadConfig(write(valid));
    expect(none.ok && none.value.maxEngineers).toBeUndefined();
  });

  test("0 and a non-integer are refused naming the key", () => {
    for (const bad of [0, 2.5, "3", -1]) {
      const res = loadConfig(write({ ...valid, maxEngineers: bad }));
      expect(
        !res.ok && res.error.kind === "invalid" && res.error.problems.map((p) => p.key),
      ).toEqual(["maxEngineers"]);
    }
  });
});

describe("answerer config", () => {
  const answerer = (a: unknown) => loadConfig(write({ answerer: a }));
  const refusedKeys = (a: unknown) => {
    const res = answerer(a);
    return res.ok ? null : describeConfigError(res.error);
  };

  test("no answerer parses", () => {
    expect(loadConfig(write({}))).toEqual({ ok: true, value: { ...LOW } });
  });

  test("a model alone gets the default cap of 200", () => {
    expect(answerer({ model: "m-x" })).toEqual({
      ok: true,
      value: { answerer: { model: "m-x", daily_cap: 200 }, ...LOW },
    });
  });

  test.each([5, 0])("a daily_cap of %d is kept exactly", (daily_cap) => {
    expect(answerer({ model: "m-x", daily_cap })).toEqual({
      ok: true,
      value: { answerer: { model: "m-x", daily_cap }, ...LOW },
    });
  });

  test("an answerer with no model is refused", () => {
    expect(refusedKeys({ daily_cap: 5 })).toContain("answerer.model");
  });

  test("an empty model is refused and the error names answerer.model", () => {
    expect(refusedKeys({ model: "" })).toContain("answerer.model");
  });

  test.each([-1, 1.5])(
    "a daily_cap of %d is refused and the error names answerer.daily_cap",
    (c) => {
      expect(refusedKeys({ model: "m-x", daily_cap: c })).toContain("answerer.daily_cap");
    },
  );
});

describe("em.digest_interval_seconds", () => {
  const withKey = (v: number) => ({ ...valid, em: { digest_interval_seconds: v } });

  test("the reader defaults to 3600 and reads the key", async () => {
    const mod = await import("../../../src/core/config.ts");
    expect(mod.emDigestIntervalSeconds(valid)).toBe(3600);
    expect(mod.emDigestIntervalSeconds(withKey(120))).toBe(120);
  });

  test("59 and 120.5 are refused, 120 is kept", () => {
    expect(loadConfig(write(withKey(59))).ok).toBe(false);
    expect(loadConfig(write(withKey(120.5))).ok).toBe(false);
    expect(loadConfig(write(withKey(120))).ok).toBe(true);
  });
});

describe("em quiet hours and time zone", () => {
  const withEm = (em: object) => ({ ...valid, em });

  test("the readers default alone and read the keys", async () => {
    const mod = await import("../../../src/core/config.ts");
    expect(mod.emQuietHours?.(valid)).toEqual({ start: "22:00", end: "08:00" });
    expect(mod.emQuietHours?.(withEm({ quiet_start: "23:30", quiet_end: "06:15" }))).toEqual({
      start: "23:30",
      end: "06:15",
    });
    expect(mod.emQuietHours?.(withEm({ quiet_start: "23:30" }))).toEqual({
      start: "23:30",
      end: "08:00",
    });
    expect(mod.emQuietHours?.(withEm({ quiet_end: "06:15" }))).toEqual({
      start: "22:00",
      end: "06:15",
    });
    expect(mod.emTimezone?.(valid)).toBe("UTC");
    expect(mod.emTimezone?.(withEm({ timezone: "Asia/Kolkata" }))).toBe("Asia/Kolkata");
  });

  test("the schema rejects bad times and zones", () => {
    for (const bad of ["24:00", "7:00", "22:60"])
      expect(loadConfig(write(withEm({ quiet_start: bad }))).ok).toBe(false);
    expect(loadConfig(write(withEm({ timezone: "Not/AZone" }))).ok).toBe(false);
    expect(loadConfig(write(withEm({ timezone: "Asia/Kolkata", quiet_end: "06:15" }))).ok).toBe(
      true,
    );
  });
});

describe("sessions denied_tools config", () => {
  const keys = (names: unknown) => {
    const res = loadConfig(write({ sessions: { tl: { denied_tools: names } } }));
    return res.ok ? null : res.error.kind === "invalid" ? res.error.problems.map((p) => p.key) : [];
  };

  test.each([["Bash"], ["Read"], ["Not a tool"], ["Artifact", "Artifact"]])(
    "%p is refused with the path",
    (...names) => {
      expect(keys(names)?.some((k) => k.startsWith("sessions.tl.denied_tools"))).toBe(true);
    },
  );

  test("names are accepted and reach launchLimits", async () => {
    const res = loadConfig(write({ sessions: { tl: { denied_tools: ["Artifact", "Workflow"] } } }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const mod = await import("../../../src/core/config.ts");
    expect(mod.launchLimits(res.value, "tl").deniedTools).toEqual(["Artifact", "Workflow"]);
    expect(mod.launchLimits(res.value, "em").deniedTools).toBeUndefined();
  });
});

describe("gate_check", () => {
  test("the default gate ceiling is 600 s", () => {
    const res = loadConfig(write(valid));
    expect(res.ok && gateCheck(res.value).ceilingS).toBe(600);
  });
});

test("manager project verification commands enforce limits and reject repository configuration", () => {
  const project = (commands: unknown) => ({
    projects: { sandbox: { repo: "/hq/x", verification_commands: commands } },
  });
  const command = { argv: ["true", "literal"], timeout_ms: 30000 };
  expect(configModule.Config.safeParse(project([command])).success).toBe(true);
  expect(
    configModule.Config.safeParse(project(Array.from({ length: 6 }, () => command))).success,
  ).toBe(false);
  expect(configModule.Config.safeParse(project([{ ...command, timeout_ms: 30001 }])).success).toBe(
    false,
  );
  const repo = { lint: ["true"], test: ["true"], test_report: "junit.xml" };
  expect(configModule.RepoConfig.safeParse(repo).success).toBe(true);
  const added = configModule.RepoConfig.safeParse({ ...repo, verification_commands: [command] });
  expect(added.success).toBe(false);
  expect(
    added.error?.issues.map((issue) => ({
      code: issue.code,
      keys: "keys" in issue ? issue.keys : [],
    })),
  ).toEqual([{ code: "unrecognized_keys", keys: ["verification_commands"] }]);
});

describe("repo config: pmv_environment no_version_page", () => {
  const repo = { lint: ["true"], test: ["true"], test_report: "junit.xml" };
  const web = { name: "s", base_url: "https://e.test" };

  test("no_version_page loads alone", () => {
    expect(
      loadRepoConfig(write({ ...repo, pmv_environment: { ...web, no_version_page: true } })).ok,
    ).toBe(true);
  });

  test("no_version_page with version_path is refused, naming both", () => {
    const res = loadRepoConfig(
      write({
        ...repo,
        pmv_environment: { ...web, no_version_page: true, version_path: "/version" },
      }),
    );
    const text = !res.ok && describeConfigError(res.error);
    expect(text).toContain("no_version_page");
    expect(text).toContain("version_path");
  });
});

describe("verifier_staging secret_file", () => {
  const load = (verifier_staging: unknown) =>
    loadConfig(
      write({ ...valid, projects: { sandbox: { ...valid.projects.sandbox, verifier_staging } } }),
    );

  test("proof_tools alone parses, a relative path or an unknown key fails", () => {
    expect(load({ proof_tools: ["staging-log"] }).ok).toBe(true);
    expect(load({ secret_file: "/abs/file", proof_tools: ["staging-log"] }).ok).toBe(true);
    expect(load({ secret_file: "rel/file", proof_tools: ["staging-log"] }).ok).toBe(false);
    expect(load({ proof_tools: ["staging-log"], extra: 1 }).ok).toBe(false);
  });
});

describe("cleanup garbage-collection keys", () => {
  const problemKeys = (cleanup: unknown) => {
    const res = loadConfig(write({ cleanup }));
    return !res.ok && res.error.kind === "invalid" ? res.error.problems.map((p) => p.key) : null;
  };

  test.each([
    ["retention_days", 0],
    ["retention_days", 1.5],
    ["transcript_archive_days", 0],
    ["transcript_archive_days", 2.5],
  ])("%s of %p is refused by key name", (key, value) => {
    expect(problemKeys({ [key]: value })).toEqual([`cleanup.${key}`]);
  });

  test("transcripts takes archive or delete only", () => {
    expect(loadConfig(write({ cleanup: { transcripts: "delete" } })).ok).toBe(true);
    expect(problemKeys({ transcripts: "keep" })).toEqual(["cleanup.transcripts"]);
  });

  test("an unset key gives its default", () => {
    expect(configModule.cleanupGcOf?.(undefined)).toEqual({
      retention_days: 1,
      transcripts: "archive",
      transcript_archive_days: 14,
    });
    expect(configModule.cleanupGcOf?.({ retention_days: 3 })?.retention_days).toBe(3);
  });
});
