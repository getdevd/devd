import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Transport, TransportError } from "../../../src/remote/transport.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OLD = "/old/clone/.devd/worktrees/A-1";
const NEW = "/new/clone/.devd/worktrees/A-1";
const OLD_HEAD = "1111111111111111111111111111111111111111";
const NEW_HEAD = "2222222222222222222222222222222222222222";
const ssh = { host: "h.net", user: "dev", key: "/keys/k" };
const CONFIG = {
  claude_model: "claude-opus-5-5",
  machines: {
    vm1: { slots: 1, ssh, repos: { p1: ["/old/clone"] } },
    vm2: { slots: 1, ssh, repos: { p1: ["/new/clone"] } },
  },
};

type Side = {
  branch?: string;
  head?: string;
  ahead?: string;
  /** The ancestor test: exit 0 (builds on the other head), 1 (diverged) or 128 (unknown). */
  ancestor?: number;
  /** The target is an older commit of the recorded head's history. */
  behind?: boolean;
  exists?: boolean;
  /** A git read that fails with this exit code. */
  failRevList?: boolean;
  /** The default branch origin's HEAD names. Defaults to main. */
  base?: string;
  unreachable?: boolean;
};

/** The exit of `merge-base --is-ancestor <older> <newer>`. */
function ancestorExit(git: readonly string[], side: Side, other: Side): number {
  if (side.behind) return git[2] === OLD_HEAD ? 1 : 0;
  return other.ancestor ?? side.ancestor ?? 0;
}

/** The `rev-list --count <range>` answer: it fails when the range is not against origin's default branch. */
function revList(range: string | undefined, side: Side) {
  const base = `origin/${side.base ?? "main"}`;
  if (range !== `${base}..HEAD`) return ran(128, "", `fatal: ambiguous argument '${range}'`);
  return side.failRevList
    ? ran(128, "", `bad revision '${range}'`)
    : ran(0, `${side.ahead ?? "0"}\n`);
}

function answer(argv: readonly string[], side: Side, other: Side, head: string) {
  if (side.unreachable) return err<TransportError>({ kind: "unreachable", detail: "no answer" });
  if (argv[0] === "test") return ran(side.exists === false ? 1 : 0);
  const git = argv.slice(3);
  if (git[0] === "merge-base") return ran(ancestorExit(git, side, other));
  if (git[0] === "rev-parse" && git[1] === "--abbrev-ref")
    return ran(0, `${side.branch ?? "devd/A-1"}\n`);
  if (git[0] === "rev-parse") return ran(0, `${side.head ?? head}\n`);
  if (git[0] === "symbolic-ref") return ran(0, `origin/${side.base ?? "main"}\n`);
  if (git[0] !== "rev-list") return ran(1, "", "unexpected");
  return revList(git[2], side);
}

let adoptFails = false;

function rig(old: Side, target: Side) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const dbPath = join(home, ".devd", "devd.db");
  const open = () => {
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  const store = open();
  store.insertSession({
    session_id: SID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "vm1",
    runtime: "remote",
    handle: "h",
    cwd: OLD,
    status: "gone",
    started_at: 1,
  });
  store.close();
  const calls: { machine: string; argv: readonly string[] }[] = [];
  /** The session records the worker on each machine was told about. */
  const adopted: { machine: string; request: Record<string, unknown> }[] = [];
  const WorkerRequest = z.looseObject({ session_id: z.string() });
  /** The worker on a machine: it knows only the sessions it was told about by `adopt`. */
  const worker = (machine: string, verb: string | undefined, stdin: string | undefined) => {
    const said = (reply: object) => ran(0, `${JSON.stringify(reply)}\n`);
    const request = WorkerRequest.parse(JSON.parse(stdin ?? "{}"));
    const id = request.session_id;
    if (verb === "adopt") {
      if (adoptFails) return said({ result: "failed", reason: "no clone" });
      adopted.push({ machine, request });
      return said({ result: "adopted", session_id: id });
    }
    const known = adopted.some((a) => a.machine === machine && a.request.session_id === id);
    if (!known) return said({ result: "unknown", session_id: id });
    if (verb !== "resume") return said({ result: "failed", reason: `no ${verb} in this fake` });
    return said({
      result: "resumed",
      session_id: id,
      name: "eng:A-1",
      secret_hash: "a".repeat(64),
    });
  };
  const transport: Transport = {
    async exec(machine, argv, opts) {
      calls.push({ machine, argv });
      if (argv[0] === "devd" && argv[1] === "worker") return worker(machine, argv[2], opts?.stdin);
      const mine = machine === "vm1" ? old : target;
      const theirs = machine === "vm1" ? target : old;
      return answer(argv, mine, theirs, machine === "vm1" ? OLD_HEAD : NEW_HEAD);
    },
  };
  async function cli(argv: readonly string[]) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: { HOME: home },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () =>
        new FakeSessionRunner(async () => {
          throw new Error("no devd in a session");
        }),
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
      transport,
    };
    const code = await main(argv, deps);
    return { code, out, err: errText };
  }
  const row = () => {
    const s = open();
    try {
      return s.getSession(SID);
    } finally {
      s.close();
    }
  };
  return { cli, calls, adopted, row, open };
}

const REHOME = ["session", "rehome", "eng:A-1", "--machine", "vm2"];
const READS: readonly (readonly string[])[] = [
  ["rev-parse", "--abbrev-ref", "HEAD"],
  ["rev-parse", "HEAD"],
  ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
  ["rev-list", "--count", "origin/main..HEAD"],
  ["merge-base", "--is-ancestor", OLD_HEAD, NEW_HEAD],
  ["merge-base", "--is-ancestor", NEW_HEAD, OLD_HEAD],
];

/** Every transport command is `test -d <path>` or one of the read-only git forms. */
function expectNoWrites(calls: { argv: readonly string[] }[]) {
  for (const c of calls) {
    const form = c.argv[0] === "git" ? c.argv.slice(3) : c.argv;
    const allowed =
      (c.argv[0] === "devd" && c.argv[2] === "adopt") ||
      (c.argv[0] === "test" && c.argv.length === 3 && c.argv[1] === "-d") ||
      READS.some((r) => JSON.stringify(r) === JSON.stringify(form));
    expect(allowed).toBe(true);
  }
}

describe("devd session rehome", () => {
  test("tells the target worker about the session before the row moves", async () => {
    adoptFails = false;
    const r = rig({ ahead: "0" }, { ahead: "2" });
    expect((await r.cli(REHOME)).code).toBe(0);
    expect(r.adopted).toHaveLength(1);
    expect(r.adopted[0]?.machine).toBe("vm2");
    expect(r.adopted[0]?.request).toMatchObject({
      session_id: SID,
      name: "eng:A-1",
      card: "A-1",
      cwd: NEW,
    });
  });

  test("leaves the row alone when the target worker does not record the session", async () => {
    adoptFails = true;
    const r = rig({ ahead: "0" }, { ahead: "2" });
    const res = await r.cli(REHOME);
    adoptFails = false;
    expect(res.code).toBe(1);
    expect(res.err).toContain("no clone");
    expect(r.row()?.machine).toBe("vm1");
  });

  test("a rehomed session resumes on its new machine", async () => {
    adoptFails = false;
    const r = rig({ ahead: "0" }, { ahead: "2" });
    expect((await r.cli(REHOME)).code).toBe(0);
    const res = await r.cli(["resume", "eng:A-1"]);
    expect(res.err).not.toContain("the worker said unknown");
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(r.row()).toMatchObject({ machine: "vm2", status: "running" });
  });

  test("refuses a card of several repositories before any read of a machine", async () => {
    const r = rig({ ahead: "0" }, { ahead: "2" });
    const s = r.open();
    s.setCardRepos("A-1", [
      { repo_key: "a", clone_root: "/old/clone" },
      { repo_key: "b", clone_root: "/old/other" },
    ]);
    s.close();
    const before = r.row();
    const res = await r.cli(REHOME);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("a card of several repositories must stay on its machine");
    expect(r.calls).toEqual([]);
    expect(r.row()).toEqual(before);
  });

  test("points the row at the target that holds the branch ahead", async () => {
    const r = rig({ ahead: "0" }, { ahead: "2" });
    const res = await r.cli(REHOME);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(r.row()?.machine).toBe("vm2");
    expect(r.row()?.cwd).toBe(NEW);
    expect(r.calls.some((c) => c.machine === "vm2" && c.argv[2] === NEW)).toBe(true);
    expectNoWrites(r.calls);
  });

  test("succeeds when the target holds the branch at origin/main", async () => {
    const r = rig({ ahead: "0" }, { ahead: "0" });
    expect((await r.cli(REHOME)).code).toBe(0);
    expect(r.row()?.machine).toBe("vm2");
  });

  test("succeeds on a repo whose default branch is master", async () => {
    const r = rig({ base: "master" }, { base: "master" });
    const res = await r.cli(REHOME);
    expect(res.err).not.toContain("ambiguous argument");
    expect(res.code).toBe(0);
    expect(r.row()?.machine).toBe("vm2");
  });

  test("refuses a missing target worktree", async () => {
    const r = rig({}, { exists: false });
    const res = await r.cli(REHOME);
    expect(res.code).toBe(1);
    expect(res.err).toContain("no worktree");
    expect(r.row()?.machine).toBe("vm1");
  });

  test("refuses a target worktree on a different branch", async () => {
    const r = rig({}, { branch: "devd/A-2" });
    const res = await r.cli(REHOME);
    expect(res.code).toBe(1);
    expect(res.err).toContain("devd/A-2");
    expect(r.row()?.machine).toBe("vm1");
  });

  test("refuses when both machines hold commits and names both heads", async () => {
    const r = rig({ ahead: "1" }, { ahead: "3" });
    const res = await r.cli(REHOME);
    expect(res.code).toBe(1);
    expect(res.err).toContain(OLD_HEAD);
    expect(res.err).toContain(NEW_HEAD);
    expect(r.row()?.machine).toBe("vm1");
  });

  test("refuses when the recorded machine holds commits and the target none", async () => {
    const r = rig({ ahead: "2" }, { ahead: "0" });
    const res = await r.cli(REHOME);
    expect(res.code).toBe(1);
    expect(res.err).toContain(OLD_HEAD);
    expect(r.row()?.machine).toBe("vm1");
  });

  test("refuses when a machine is unreachable", async () => {
    const r = rig({ unreachable: true }, { ahead: "1" });
    const res = await r.cli(REHOME);
    expect(res.code).toBe(1);
    expect(r.row()?.machine).toBe("vm1");
    expectNoWrites(r.calls);
  });

  test("refuses when a ref is missing", async () => {
    const r = rig({ ahead: "0" }, { failRevList: true });
    const res = await r.cli(REHOME);
    expect(res.code).toBe(1);
    expect(res.err).toContain("origin/main");
    expect(r.row()?.machine).toBe("vm1");
  });

  test("refuses when the histories diverge", async () => {
    const r = rig({ ahead: "0" }, { ahead: "1", ancestor: 1 });
    const res = await r.cli(REHOME);
    expect(res.code).toBe(1);
    expect(res.err).toContain("diverge");
    expect(r.row()?.machine).toBe("vm1");
    expectNoWrites(r.calls);
  });

  test("accepts a target with no commit ahead that is behind the recorded head", async () => {
    const r = rig({ ahead: "0" }, { ahead: "0", behind: true });
    expect((await r.cli(REHOME)).code).toBe(0);
    expect(r.row()?.machine).toBe("vm2");
    expectNoWrites(r.calls);
  });

  test("refuses unrelated histories when the target holds no commit ahead", async () => {
    const r = rig({ ahead: "0" }, { ahead: "0", ancestor: 1 });
    const res = await r.cli(REHOME);
    expect(res.code).toBe(1);
    expect(res.err).toContain("diverge");
    expect(r.row()?.machine).toBe("vm1");
    expectNoWrites(r.calls);
  });

  test("refuses when the ancestor read fails", async () => {
    const r = rig({ ahead: "0" }, { ahead: "1", ancestor: 128 });
    expect((await r.cli(REHOME)).code).toBe(1);
    expect(r.row()?.machine).toBe("vm1");
  });

  test("refuses a target of hq", async () => {
    const r = rig({}, {});
    const res = await r.cli(["session", "rehome", "eng:A-1", "--machine", "hq"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("hq");
    expect(r.row()?.machine).toBe("vm1");
  });

  test("a call with no --machine is a usage error", async () => {
    const r = rig({}, {});
    const res = await r.cli(["session", "rehome", "eng:A-1"]);
    expect(res.code).toBe(2);
    expect(r.calls).toHaveLength(0);
  });
});

describe("devd resume with the worktree already on the target host", () => {
  test("the refusal names devd session rehome", async () => {
    const mod = await import("../../../src/sessions/relocate.ts").catch(() => null);
    expect(mod?.createRelocator).toBeDefined();
    const { fakeWorker } = await import("../../helpers/fake-worker.ts");
    const relocator = mod?.createRelocator({
      machines: CONFIG.machines,
      transport: { exec: async () => ran(0) },
      worker: fakeWorker([]),
      git: async () => err("no local git"),
      version: "1",
      cardText: () => ({ ok: true, value: { connection: "c", title: "t", description: "d" } }),
    });
    const res = await relocator?.start(
      {
        session_id: SID,
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p1",
        machine: "vm1",
        runtime: "remote",
        handle: "h",
        cwd: OLD,
        status: "gone",
        state: "stopped",
        substate: "unrecorded",
        seq: 1,
        started_at: 1,
        resumed_at: null,
        final_usage_at: null,
        exit_reason: null,
        input_tokens: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        output_tokens: null,
        blocks_in_row: 0,
        idle_since: null,
        auto_resumes: 0,
        nudges_in_attempt: 0,
        stopping_since: null,
        unreachable_error: null,
        power_state: null,
        last_activity_at: null,
        liveness: null,
        unreachable_since: null,
        unreachable_from: null,
      },
      { machine: "vm2", repoPath: "/new/clone" },
      "go",
    );
    expect(res?.ok).toBe(false);
    if (res && !res.ok) expect(res.error).toContain("devd session rehome eng:A-1 --machine vm2");
  });
});

describe("rehome source", () => {
  test("names no literal origin/main", async () => {
    const text = await Bun.file(join(import.meta.dir, "../../../src/sessions/relocate.ts")).text();
    const code = text
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\/?\*)/.test(l))
      .join("\n");
    expect(code).not.toContain("origin/main");
  });
});
