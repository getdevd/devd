import { describe, expect, test } from "bun:test";

const T0 = 1_000_000;
const rows = [
  { tool: "gh", host: "api.github.com", trigger: "x" },
  { tool: "curl", host: "github.com", trigger: "x" },
  { tool: "curl", host: "@deploy-origins", trigger: "x" },
  { tool: "gcloud", host: "*.googleapis.com", trigger: "x" },
];
const allowlist = { rows };

async function load() {
  const mod = await import("../../../scripts/e2e/egress/check.ts").catch(() => null);
  expect(mod?.checkRun).toBeDefined();
  if (!mod) throw new Error("no module");
  return mod;
}

const manager = {
  t: T0,
  start: T0 - 9000,
  pid: 500,
  ppid: 1,
  exe: "/usr/lib/systemd/systemd",
  cgroup: "/user.slice/user-1.slice/user@1.service/init.scope",
};
const sessionProc = {
  t: T0,
  start: T0 - 1000,
  ppid: 500,
  exe: "/usr/bin/curl",
  pid: 10,
  cgroup: "/user.slice/user-1001.slice/user@1001.service/app.slice/devd-session-abc.service",
};

describe("checkRun", () => {
  test("a listed (tool, host) passes", async () => {
    const { checkRun } = await load();
    const r = checkRun({
      resolved: [{ t: T0, name: "api.github.com", addr: "140.82.1.1" }],
      dropped: [],
      news: [],
      execs: [],
      connects: [{ t: T0 + 50, exe: "/usr/bin/gh", addr: "140.82.1.1", port: 443, pid: 10 }],
      procs: [sessionProc],
      allowlist,
    });
    expect(r.ok).toBe(true);
  });

  test("an unlisted host fails and is named; the wrong tool for a host fails", async () => {
    const { checkRun } = await load();
    const r = checkRun({
      resolved: [
        { t: T0, name: "evil.example", addr: "198.51.100.1" },
        { t: T0, name: "api.github.com", addr: "140.82.1.1" },
      ],
      dropped: [],
      news: [],
      execs: [],
      connects: [
        { t: T0 + 5, exe: "/usr/bin/curl", addr: "198.51.100.1", port: 443, pid: 10 },
        { t: T0 + 6, exe: "/usr/bin/curl", addr: "140.82.1.1", port: 443, pid: 11 },
      ],
      procs: [],
      allowlist,
    });
    expect(r.ok).toBe(false);
    expect(r.failures.map((f) => f.hosts[0])).toEqual(["evil.example", "api.github.com"]);
  });

  test("a connect with no lookup, or a lookup older than 10 s, fails by address", async () => {
    const { checkRun } = await load();
    const r = checkRun({
      resolved: [{ t: T0 - 10_001, name: "github.com", addr: "140.82.1.1" }],
      dropped: [],
      news: [],
      execs: [],
      connects: [
        { t: T0, exe: "/usr/bin/curl", addr: "140.82.1.1", port: 443, pid: 1 },
        { t: T0, exe: "/usr/bin/curl", addr: "192.0.2.13", port: 80, pid: 2 },
      ],
      procs: [],
      allowlist,
    });
    expect(r.failures.map((f) => f.kind)).toEqual(["unnamed", "unnamed"]);
    expect(r.failures.map((f) => f.hosts[0])).toEqual(["140.82.1.1", "192.0.2.13"]);
  });

  test("an address with two names, one unlisted, fails and names both", async () => {
    const { checkRun } = await load();
    const r = checkRun({
      resolved: [
        { t: T0, name: "github.com", addr: "192.0.2.12" },
        { t: T0 + 1, name: "shared-probe.unlisted.test", addr: "192.0.2.12" },
      ],
      dropped: [],
      news: [],
      execs: [],
      connects: [{ t: T0 + 2, exe: "/usr/bin/curl", addr: "192.0.2.12", port: 443, pid: 1 }],
      procs: [],
      allowlist,
    });
    expect(r.failures[0]?.kind).toBe("ambiguous");
    expect(r.failures[0]?.hosts).toContain("shared-probe.unlisted.test");
  });

  test("a dropped DNS query fails; loopback connects are ignored", async () => {
    const { checkRun } = await load();
    const r = checkRun({
      resolved: [],
      dropped: [{ t: T0, dst: "8.8.8.8", port: 53 }],
      news: [],
      execs: [],
      connects: [{ t: T0, exe: "/usr/bin/curl", addr: "127.0.0.54", port: 53, pid: 1 }],
      procs: [],
      allowlist,
    });
    expect(r.failures.map((f) => f.kind)).toEqual(["dropped-dns", "no-connects"]);
  });

  test("wildcard and @ sets match; an interpreter exe takes the script's name", async () => {
    const { checkRun, toolOf } = await load();
    const r = checkRun({
      resolved: [
        { t: T0, name: "compute.googleapis.com", addr: "1.1.1.1" },
        { t: T0, name: "app.example.org", addr: "2.2.2.2" },
      ],
      dropped: [],
      news: [],
      execs: [],
      connects: [
        { t: T0, exe: "/usr/bin/python3.11", addr: "1.1.1.1", port: 443, pid: 5 },
        { t: T0, exe: "/usr/bin/curl", addr: "2.2.2.2", port: 443, pid: 6 },
      ],
      procs: [
        {
          t: T0,
          start: T0 - 1000,
          ppid: 500,
          pid: 5,
          exe: "/usr/bin/python3.11",
          cgroup: "/x",
          argv: ["python3", "/usr/lib/google-cloud-sdk/bin/gcloud"],
        },
      ],
      allowlist,
      sets: { "@deploy-origins": ["app.example.org"] },
    });
    expect(r.ok).toBe(true);
    expect(toolOf("/usr/lib/git-core/git-remote-https", undefined)).toBe("git");
    // `bun install` is a bun command, not a script named install.
    expect(toolOf("/home/u/.bun/bin/bun", ["bun", "install", "--frozen-lockfile"])).toBe("bun");
    expect(toolOf("/usr/bin/node", ["node", "/srv/app/serve.js"])).toBe("serve.js");
  });
});

describe("checkRun, fail closed", () => {
  test("a run with no connect fails", async () => {
    const { checkRun } = await load();
    const r = checkRun({
      resolved: [],
      dropped: [],
      news: [],
      execs: [],
      connects: [],
      procs: [],
      allowlist,
    });
    expect(r.failures.map((f) => f.kind)).toEqual(["no-connects"]);
  });

  test("a firewall-logged connection with no audit record fails by address", async () => {
    const { checkRun } = await load();
    const r = checkRun({
      resolved: [{ t: T0, name: "github.com", addr: "140.82.1.1" }],
      dropped: [],
      execs: [],
      news: [
        { t: T0, dst: "140.82.1.1", port: 443 },
        { t: T0, dst: "203.0.113.9", port: 443 },
      ],
      connects: [{ t: T0 + 1, exe: "/usr/bin/curl", addr: "140.82.1.1", port: 443, pid: 1 }],
      procs: [],
      allowlist,
    });
    expect(r.failures.map((f) => `${f.kind} ${f.hosts[0]}`)).toEqual(["no-audit 203.0.113.9"]);
  });

  test("a reused pid of another program is not taken for the maker", async () => {
    const { checkRun } = await load();
    const r = checkRun({
      resolved: [{ t: T0, name: "x.unlisted.test", addr: "192.0.2.10" }],
      dropped: [],
      news: [],
      execs: [],
      connects: [{ t: T0, exe: "/usr/bin/curl", addr: "192.0.2.10", port: 443, pid: 10 }],
      procs: [
        {
          t: T0,
          start: T0 - 1000,
          ppid: 500,
          pid: 10,
          exe: "/usr/bin/sleep",
          cgroup: "/a/devd-session-z.service",
        },
      ],
      allowlist,
    });
    expect(r.seen[0]?.unit).toBeNull();
  });

  test("a reused pid of the same exe, ended before the connect, is not the maker", async () => {
    const { checkRun } = await load();
    const r = checkRun({
      resolved: [{ t: T0, name: "x.unlisted.test", addr: "192.0.2.10" }],
      dropped: [],
      news: [],
      execs: [],
      connects: [{ t: T0, exe: "/usr/bin/curl", addr: "192.0.2.10", port: 443, pid: 10 }],
      procs: [{ ...sessionProc, start: T0 - 5000, ppid: 500, end: T0 - 4000 }],
      allowlist,
    });
    expect(r.seen[0]?.unit).toBeNull();
  });

  test("one audit record cannot satisfy two firewall records", async () => {
    const { checkRun } = await load();
    const r = checkRun({
      resolved: [{ t: T0, name: "github.com", addr: "140.82.1.1" }],
      dropped: [],
      execs: [],
      news: [
        { t: T0, dst: "140.82.1.1", port: 443 },
        { t: T0 + 1, dst: "140.82.1.1", port: 443 },
      ],
      connects: [{ t: T0 + 1, exe: "/usr/bin/curl", addr: "140.82.1.1", port: 443, pid: 1 }],
      procs: [],
      allowlist,
    });
    expect(r.failures.map((f) => f.kind)).toEqual(["no-audit"]);
  });

  test("firewall records are matched to audit records in whatever order they come", async () => {
    const { checkRun } = await load();
    const r = checkRun({
      resolved: [{ t: T0, name: "github.com", addr: "140.82.1.1" }],
      dropped: [],
      execs: [],
      // The first record fits both audit records; the second fits only the first one.
      news: [
        { t: T0 + 4000, dst: "140.82.1.1", port: 443 },
        { t: T0 - 4000, dst: "140.82.1.1", port: 443 },
      ],
      connects: [
        { t: T0, exe: "/usr/bin/curl", addr: "140.82.1.1", port: 443, pid: 1 },
        { t: T0 + 8000, exe: "/usr/bin/curl", addr: "140.82.1.1", port: 443, pid: 2 },
      ],
      procs: [],
      allowlist,
    });
    expect(r.failures.filter((f) => f.kind === "no-audit")).toEqual([]);
  });

  test("a maker the sampler missed gets the unit of its exec ancestor", async () => {
    const { checkRun } = await load();
    const r = checkRun({
      resolved: [{ t: T0, name: "session-probe.unlisted.test", addr: "192.0.2.10" }],
      dropped: [],
      news: [],
      // curl (pid 30) and its shell (pid 20) were never sampled; claude (pid 10) was.
      execs: [
        { t: T0 - 50, pid: 20, ppid: 10, exe: "/usr/bin/bash" },
        { t: T0 - 20, pid: 30, ppid: 20, exe: "/usr/bin/curl" },
        { t: T0 - 90, pid: 10, ppid: 500, exe: "/usr/bin/claude" },
      ],
      connects: [{ t: T0, exe: "/usr/bin/curl", addr: "192.0.2.10", port: 443, pid: 30, ppid: 20 }],
      procs: [{ ...sessionProc, exe: "/usr/bin/claude" }, manager],
      allowlist,
    });
    expect(r.seen[0]?.unit).toBe("devd-session-abc.service");
  });

  test("any logged UDP flow fails the run, even to a listed host with a connect", async () => {
    const { checkRun } = await load();
    const r = checkRun({
      resolved: [{ t: T0, name: "github.com", addr: "140.82.1.1" }],
      dropped: [],
      execs: [],
      news: [{ t: T0, dst: "140.82.1.1", port: 443, src: "10.0.0.2", sport: 5000, proto: "UDP" }],
      connects: [{ t: T0, exe: "/usr/bin/curl", addr: "140.82.1.1", port: 443, pid: 1 }],
      procs: [],
      allowlist,
    });
    expect(r.failures.map((f) => `${f.kind} ${f.hosts[0]}`)).toEqual(["udp 140.82.1.1"]);
  });

  test("a control needs the chain to reach the unit's main process", async () => {
    const { checkRun, checkControl, SESSION_UNIT, SESSION_MAIN } = await load();
    const cg = "/user.slice/user@1.service/app.slice/devd-session-abc.service";
    const base = {
      resolved: [{ t: T0, name: "session-probe.unlisted.test", addr: "192.0.2.10" }],
      dropped: [],
      news: [],
      execs: [],
      connects: [
        { t: T0 + 1, exe: "/usr/bin/curl", addr: "192.0.2.10", port: 443, pid: 30, ppid: 20 },
      ],
      allowlist,
    };
    const proc = (pid: number, ppid: number, exe: string) => ({
      t: T0,
      start: T0 - 1000,
      pid,
      ppid,
      exe,
      cgroup: cg,
    });
    const control = {
      name: "a",
      host: "session-probe.unlisted.test",
      unit: SESSION_UNIT,
      main: SESSION_MAIN,
    };
    const execs = [
      { t: T0 - 5, pid: 30, ppid: 20, exe: "/usr/bin/curl" },
      { t: T0 - 50, pid: 20, ppid: 10, exe: "/usr/bin/bash" },
      { t: T0 - 90, pid: 10, ppid: 500, exe: "/usr/bin/tmux" },
    ];
    const procs = [proc(20, 10, "/usr/bin/bash"), proc(10, 500, "/usr/bin/tmux"), manager];
    const viaTmux = checkRun({ ...base, execs, procs });
    // Removing any one audited link rejects the control.
    for (const [i] of execs.entries()) {
      const less = execs.filter((_, j) => j !== i);
      expect(checkControl(checkRun({ ...base, execs: less, procs }), control).ok).toBe(false);
    }
    expect(checkControl(viaTmux, control).ok).toBe(true);
    const wrongMain = checkRun({
      ...base,
      execs,
      procs: [proc(20, 10, "/usr/bin/bash"), proc(10, 77, "/usr/bin/tmux"), manager],
    });
    expect(checkControl(wrongMain, control).ok).toBe(false);
    const missingParent = checkRun({ ...base, execs, procs: [proc(20, 500, "/usr/bin/bash")] });
    expect(checkControl(missingParent, control).ok).toBe(false);
    const noManager = checkRun({ ...base, execs, procs: [proc(20, 500, "/usr/bin/tmux")] });
    expect(checkControl(noManager, control).ok).toBe(false);
    expect(viaTmux.seen[0]?.ancestry).toEqual(["/usr/bin/curl", "/usr/bin/bash", "/usr/bin/tmux"]);
    expect(checkControl(wrongMain, control).ok).toBe(false);
  });

  test("a missing log file throws", async () => {
    const mod = await load();
    expect(() => mod.readLines("/nonexistent/connects.jsonl", mod.Connect)).toThrow("missing");
  });
});

describe("checkControl", () => {
  test("a control passes only when the run fails naming its host under the unit", async () => {
    const { checkRun, checkControl, SESSION_UNIT } = await load();
    const report = checkRun({
      resolved: [{ t: T0, name: "session-probe.unlisted.test", addr: "192.0.2.10" }],
      dropped: [],
      news: [],
      execs: [
        { t: T0 - 5, pid: 10, ppid: 20, exe: "/usr/bin/curl" },
        { t: T0 - 50, pid: 20, ppid: 500, exe: "/usr/bin/tmux" },
      ],
      connects: [
        { t: T0 + 1, exe: "/usr/bin/curl", addr: "192.0.2.10", port: 443, pid: 10, ppid: 20 },
      ],
      procs: [{ ...sessionProc, pid: 20, exe: "/usr/bin/tmux" }, manager],
      allowlist,
    });
    const control = { name: "a", host: "session-probe.unlisted.test", unit: SESSION_UNIT };
    expect(checkControl(report, control).ok).toBe(true);
    expect(checkControl(report, { ...control, host: "other.test" }).ok).toBe(false);
    const noUnit = checkRun({
      resolved: [{ t: T0, name: "session-probe.unlisted.test", addr: "192.0.2.10" }],
      dropped: [],
      news: [],
      execs: [],
      connects: [{ t: T0 + 1, exe: "/usr/bin/curl", addr: "192.0.2.10", port: 443, pid: 10 }],
      procs: [
        {
          t: T0,
          start: T0 - 1000,
          ppid: 500,
          pid: 10,
          exe: "/usr/bin/curl",
          cgroup: "/user.slice/session-3.scope",
        },
      ],
      allowlist,
    });
    expect(checkControl(noUnit, control).ok).toBe(false);
    // The sampled curl is in the unit, but no audited ancestry leads there: not accepted.
    const noAncestry = checkRun({
      resolved: [{ t: T0, name: "session-probe.unlisted.test", addr: "192.0.2.10" }],
      dropped: [],
      news: [],
      execs: [],
      connects: [{ t: T0 + 1, exe: "/usr/bin/curl", addr: "192.0.2.10", port: 443, pid: 10 }],
      procs: [sessionProc],
      allowlist,
    });
    expect(checkControl(noAncestry, control).ok).toBe(false);
  });

  test("the shared-address control is credited to the ambiguous connection, not an earlier one", async () => {
    const { checkRun, checkControl, SESSION_UNIT } = await load();
    const common = {
      dropped: [],
      news: [],
      execs: [
        { t: T0 - 50, pid: 20, ppid: 500, exe: "/usr/bin/tmux" },
        { t: T0, pid: 31, ppid: 20, exe: "/usr/bin/curl" },
        { t: T0 + 5000, pid: 32, ppid: 20, exe: "/usr/bin/curl" },
      ],
      procs: [{ ...sessionProc, pid: 20, exe: "/usr/bin/tmux" }, manager],
      allowlist: { rows: [...rows, { tool: "curl", host: "listed-probe.test", trigger: "x" }] },
    };
    const control = { name: "c", host: "shared-probe.unlisted.test", unit: SESSION_UNIT };
    // The session only curls the listed name: no connection names the unlisted one.
    const onlyListed = checkRun({
      ...common,
      resolved: [
        { t: T0, name: "listed-probe.test", addr: "192.0.2.12" },
        { t: T0 + 5000, name: "shared-probe.unlisted.test", addr: "192.0.2.12" },
      ],
      connects: [
        { t: T0 + 1, exe: "/usr/bin/curl", addr: "192.0.2.12", port: 443, pid: 31, ppid: 20 },
        { t: T0 + 20_000, exe: "/usr/bin/curl", addr: "192.0.2.12", port: 443, pid: 32 },
      ],
    });
    expect(checkControl(onlyListed, control).ok).toBe(false);
    // Both curls ran in the session; the second one sees both names.
    const both = checkRun({
      ...common,
      resolved: [
        { t: T0, name: "listed-probe.test", addr: "192.0.2.12" },
        { t: T0 + 5000, name: "shared-probe.unlisted.test", addr: "192.0.2.12" },
      ],
      connects: [
        { t: T0 + 1, exe: "/usr/bin/curl", addr: "192.0.2.12", port: 443, pid: 31, ppid: 20 },
        { t: T0 + 5001, exe: "/usr/bin/curl", addr: "192.0.2.12", port: 443, pid: 32, ppid: 20 },
      ],
    });
    expect(checkControl(both, control).ok).toBe(true);
  });

  test("a connect made by the unit's own main process has a lineage", async () => {
    const { checkRun, checkControl, POLL_UNIT, POLL_MAIN } = await load();
    const cg = "/user.slice/user-1001.slice/user@1001.service/app.slice/devd-poll.service";
    const report = checkRun({
      resolved: [{ t: T0, name: "poll-probe.unlisted.test", addr: "192.0.2.11" }],
      dropped: [],
      news: [],
      execs: [{ t: T0 - 50, pid: 40, ppid: 500, exe: "/home/u/.devd/bin/devd" }],
      connects: [
        { t: T0, exe: "/home/u/.devd/bin/devd", addr: "192.0.2.11", port: 443, pid: 40, ppid: 500 },
      ],
      procs: [
        { t: T0, start: T0 - 100, pid: 40, ppid: 500, exe: "/home/u/.devd/bin/devd", cgroup: cg },
        manager,
      ],
      allowlist,
    });
    const control = {
      name: "b",
      host: "poll-probe.unlisted.test",
      unit: POLL_UNIT,
      main: POLL_MAIN,
    };
    expect(checkControl(report, control).ok).toBe(true);
  });

  test("a compressed IPv6 address in the kernel log equals the audit address", async () => {
    const audit = await import("../../../scripts/e2e/egress/audit.ts").catch(() => null);
    expect(audit?.normAddr).toBeDefined();
    if (!audit) throw new Error("no module");
    const full = "2606:4700:0:0:0:0:6810:84e5";
    expect(audit.normAddr("2606:4700::6810:84e5")).toBe(full);
    expect(audit.normAddr("2606:4700:0000:0000:0000:0000:6810:84E5")).toBe(full);
    expect(audit.normAddr("::1")).toBe("0:0:0:0:0:0:0:1");
    expect(audit.normAddr("::ffff:1.2.3.4")).toBe("1.2.3.4");
    expect(audit.normAddr("140.82.1.1")).toBe("140.82.1.1");
    const rows = audit.parseNew(
      "1700000001.5 host kernel: devd-egress-new IN= SRC=fd00::2 DST=2606:4700::6810:84e5 PROTO=TCP SPT=40000 DPT=443",
    );
    expect(rows[0]?.dst).toBe(full);
  });

  test("an expanded IPv6 loopback connect is local, not an unnamed connect", async () => {
    const { checkRun } = await load();
    const r = checkRun({
      resolved: [{ t: T0, name: "github.com", addr: "140.82.1.1" }],
      dropped: [],
      news: [
        { t: T0, dst: "140.82.1.1", port: 443, proto: "TCP" },
        { t: T0, dst: "0:0:0:0:0:0:0:1", port: 8080, proto: "TCP" },
      ],
      execs: [],
      connects: [
        { t: T0, exe: "/usr/bin/curl", addr: "140.82.1.1", port: 443, pid: 1 },
        { t: T0, exe: "/usr/bin/bun", addr: "0:0:0:0:0:0:0:1", port: 8080, pid: 2 },
      ],
      procs: [],
      allowlist,
    });
    expect(r.ok).toBe(true);
  });

  test("a control that needs a failure kind rejects another kind on the same host", async () => {
    const { checkRun, checkControl } = await load();
    const base = {
      dropped: [],
      execs: [],
      procs: [],
      allowlist,
    };
    // Fixed-IP control: a firewall record with no audit connect is a no-audit failure, not
    // proof that an audited unnamed connect was rejected.
    const noAudit = checkRun({
      ...base,
      resolved: [],
      news: [{ t: T0, dst: "192.0.2.13", port: 80, proto: "TCP" }],
      connects: [{ t: T0, exe: "/usr/bin/curl", addr: "140.82.1.1", port: 443, pid: 1 }],
    });
    const unnamed: { name: string; host: string; kind: "unnamed" } = {
      name: "d",
      host: "192.0.2.13",
      kind: "unnamed",
    };
    expect(checkControl(noAudit, unnamed).ok).toBe(false);
    const audited = checkRun({
      ...base,
      resolved: [],
      news: [{ t: T0, dst: "192.0.2.13", port: 80, proto: "TCP" }],
      connects: [{ t: T0, exe: "/usr/bin/curl", addr: "192.0.2.13", port: 80, pid: 1 }],
    });
    expect(checkControl(audited, unnamed).ok).toBe(true);
    // Shared-address control: an ordinary unlisted failure is not an ambiguous one.
    const plain = checkRun({
      ...base,
      resolved: [{ t: T0, name: "shared-probe.unlisted.test", addr: "192.0.2.12" }],
      news: [],
      connects: [{ t: T0, exe: "/usr/bin/curl", addr: "192.0.2.12", port: 443, pid: 1 }],
    });
    const shared: { name: string; host: string; kind: "ambiguous"; also: string[] } = {
      name: "c",
      host: "shared-probe.unlisted.test",
      kind: "ambiguous",
      also: ["listed-probe.test"],
    };
    expect(checkControl(plain, shared).ok).toBe(false);
    const both = checkRun({
      ...base,
      resolved: [
        { t: T0, name: "shared-probe.unlisted.test", addr: "192.0.2.12" },
        { t: T0, name: "listed-probe.test", addr: "192.0.2.12" },
      ],
      news: [],
      connects: [{ t: T0, exe: "/usr/bin/curl", addr: "192.0.2.12", port: 443, pid: 1 }],
    });
    expect(checkControl(both, shared).ok).toBe(true);
  });

  test("a lookup after the connect does not name it", async () => {
    const { checkRun } = await load();
    const run = (lookupAt: number) =>
      checkRun({
        resolved: [{ t: lookupAt, name: "github.com", addr: "140.82.1.1" }],
        dropped: [],
        news: [],
        execs: [],
        connects: [{ t: T0, exe: "/usr/bin/curl", addr: "140.82.1.1", port: 443, pid: 1 }],
        procs: [],
        allowlist,
      });
    expect(run(T0 - 1).ok).toBe(true);
    // The same clock tick: the order is not known, and an equal stamp counts as before.
    expect(run(T0).ok).toBe(true);
    expect(run(T0 + 1).failures.map((f) => f.kind)).toEqual(["unnamed"]);
  });

  test("a connect with no lookup at all is unnamed", async () => {
    const { checkRun } = await load();
    const r = checkRun({
      resolved: [{ t: T0 - 1, name: "github.com", addr: "140.82.1.2" }],
      dropped: [],
      news: [],
      execs: [],
      connects: [{ t: T0, exe: "/usr/bin/curl", addr: "140.82.1.1", port: 443, pid: 1 }],
      procs: [],
      allowlist,
    });
    expect(r.failures.map((f) => `${f.kind} ${f.hosts[0]}`)).toEqual(["unnamed 140.82.1.1"]);
  });

  test("a passing run means the control is broken", async () => {
    const { checkRun, checkControl } = await load();
    const report = checkRun({
      resolved: [{ t: T0, name: "github.com", addr: "140.82.1.1" }],
      dropped: [],
      news: [],
      execs: [],
      connects: [{ t: T0, exe: "/usr/bin/curl", addr: "140.82.1.1", port: 443, pid: 1 }],
      procs: [],
      allowlist,
    });
    expect(report.ok).toBe(true);
    const verdict = checkControl(report, { name: "a", host: "github.com" });
    expect(verdict.ok).toBe(false);
    expect(verdict.why).toContain("check is broken");
  });
});

describe("audit and dns parsing", () => {
  test("decodes an IPv4 SOCKADDR and pairs it with its SYSCALL", async () => {
    const mod = await import("../../../scripts/e2e/egress/audit.ts").catch(() => null);
    expect(mod?.parseAudit).toBeDefined();
    if (!mod) throw new Error("no module");
    const log = [
      'type=SYSCALL msg=audit(1700000000.123:77): arch=c000003e syscall=42 success=yes pid=300 ppid=299 exe="/usr/bin/curl"',
      "type=SOCKADDR msg=audit(1700000000.123:77): saddr=02000050C0000A0A0000000000000000",
    ].join("\n");
    expect(mod.parseAudit(log)).toEqual([
      {
        t: 1700000000123,
        exe: "/usr/bin/curl",
        addr: "192.0.10.10",
        port: 80,
        pid: 300,
        ppid: 299,
      },
    ]);
    expect(
      mod.parseDropped(
        "1700000001.5 host kernel: devd-egress-dns-drop IN= DST=8.8.8.8 PROTO=UDP DPT=53",
      ),
    ).toEqual([{ t: 1700000001500, dst: "8.8.8.8", port: 53, proto: "UDP" }]);
  });

  test("answerA builds a TTL 0 answer that parse reads back", async () => {
    const dns = await import("../../../scripts/e2e/egress/dns.ts").catch(() => null);
    expect(dns?.answerA).toBeDefined();
    if (!dns) throw new Error("no module");
    const q = Buffer.from(
      "123401000001000000000000" + "0570726f6265" + "04746573740000010001",
      "hex",
    );
    const a = dns.answerA(q, "192.0.2.10");
    const p = dns.parse(a);
    expect(p.qname).toBe("probe.test");
    expect(p.answers.map((x) => x.addr)).toEqual(["192.0.2.10"]);
    expect(a.readUInt32BE(p.answers[0]?.ttlAt ?? 0)).toBe(0);
  });
});
