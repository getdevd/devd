import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { err, ok } from "../../../src/core/result.ts";
import type { SessionRow } from "../../../src/core/store.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import {
  failedReply,
  fakeWorker,
  noAnswer,
  notRun,
  startedReply,
} from "../../helpers/fake-worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded inside the file so that a base without the module fails by assertion.
const mod = await import("../../../src/sessions/relocate.ts").catch(() => null);

type Create = NonNullable<typeof mod>["createRelocator"];

/** Asserts the module exists, so a base without it fails by assertion, not by a load error. */
const create: Create = (deps) => {
  expect(mod?.createRelocator).toBeDefined();
  return (mod?.createRelocator ?? create)(deps);
};

type Call = { cwd: string; args: readonly string[] };

/** A git that answers by the first word(s) of the command; `worktree add` makes the directory. */
/** The disk effect of a worktree command; an add leaves a partial directory even when it fails. */
function touchDisk(key: string, args: readonly string[], code: number): void {
  if (key === "worktree add") {
    mkdirSync(args[4] ?? "", { recursive: true });
    writeFileSync(join(args[4] ?? "", "partial.txt"), "x");
  }
  if (key === "worktree remove" && code === 0)
    rmSync(args[3] ?? "", { recursive: true, force: true });
}

function rig(script: Partial<Record<string, { code: number; out?: string; err?: string }>> = {}) {
  const old = join(tempDir(), "old", ".devd", "worktrees", "A-1");
  const repo = join(tempDir(), "new");
  mkdirSync(old, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const calls: Call[] = [];
  const git: GitRunner = async ({ cwd, args }) => {
    calls.push({ cwd, args });
    const key = args.slice(0, 2).join(" ");
    const hit = script[key] ?? script[args[0] ?? ""];
    touchDisk(key, args, hit?.code ?? 0);
    const r = hit ?? { code: 0, out: key === "symbolic-ref --short" ? "origin/main\n" : "" };
    return ok({ exitCode: r.code, stdout: r.out ?? "", stderr: r.err ?? "" });
  };
  const worker = fakeWorker([startedReply({ cwd: join(repo, ".devd/worktrees/A-1") })]);
  const relocator = (w = worker) =>
    create({
      machines: {},
      transport: {
        exec: async () => {
          throw new Error("hq needs no transport");
        },
      },
      worker: w,
      git,
      version: "1",
      cardText: () => ok({ connection: "c", title: "t", description: "d" }),
    });
  const row: SessionRow = {
    session_id: "00000000-0000-4000-8000-0000000000a1",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: old,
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
  };
  const to = { machine: "hq", repoPath: repo };
  return { old, repo, calls, worker, relocator, row, to, path: join(repo, ".devd/worktrees/A-1") };
}

const ran = (c: Call[], first: string) => c.filter((x) => x.args[0] === first);

describe("a worktree on the new host", () => {
  test("a remote Codex conversation cannot relocate to a new worker", async () => {
    const s = rig();
    const result = await s
      .relocator()
      .start(
        { ...s.row, machine: "worker-a", runtime: "remote", launch_runner: "codex" },
        s.to,
        "continue",
      );
    expect(result).toEqual(err("the Codex conversation must stay on worker-a"));
    expect(s.calls).toHaveLength(0);
  });

  test("is made from the remote card branch and the old worktree stays as it was", async () => {
    const r = rig({ "ls-remote --exit-code": { code: 0, out: "abc\trefs/heads/devd/A-1\n" } });
    writeFileSync(join(r.old, "tracked.txt"), "t");
    writeFileSync(join(r.old, "untracked.txt"), "u");
    writeFileSync(join(r.old, "dirty.txt"), "uncommitted");
    const before = ["tracked.txt", "untracked.txt", "dirty.txt"].map((f) =>
      readFileSync(join(r.old, f), "utf8"),
    );
    const res = await r.relocator().start(r.row, r.to, "go");
    expect(res.ok).toBe(true);
    const add = ran(r.calls, "worktree").find((c) => c.args[1] === "add");
    expect(add?.args).toEqual(["worktree", "add", "-b", "devd/A-1", r.path, "origin/devd/A-1"]);
    expect(add?.cwd).toBe(r.repo);
    expect(r.worker.starts).toHaveLength(1);
    expect(r.worker.starts[0]?.req.attempt).toBe(r.row.session_id);
    // The move only reads the old worktree; its branch is on origin, so nothing is pushed.
    expect(
      r.calls.some((c) => c.cwd === r.old && !["ls-remote", "rev-parse"].includes(c.args[0] ?? "")),
    ).toBe(false);
    expect(existsSync(r.old)).toBe(true);
    const after = ["tracked.txt", "untracked.txt", "dirty.txt"].map((f) =>
      readFileSync(join(r.old, f), "utf8"),
    );
    expect(after).toEqual(before);
  });

  test("a card with no remote branch is refused by name and the worker is not called", async () => {
    const r = rig({ "ls-remote --exit-code": { code: 2 } });
    const res = await r.relocator().start(r.row, r.to, "go");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("A-1");
    expect(r.worker.starts).toHaveLength(0);
    expect(ran(r.calls, "worktree")).toHaveLength(0);
  });

  test("the worker start carries the saved title, description and connection", async () => {
    const r = rig({ "ls-remote --exit-code": { code: 0 } });
    const res = await r.relocator().start(r.row, r.to, "go");
    expect(res.ok).toBe(true);
    expect(r.worker.starts[0]?.req.card_text).toEqual({
      connection: "c",
      title: "t",
      description: "d",
    });
  });

  test("a relocated verifier keeps its role and project", async () => {
    const r = rig();
    const row: SessionRow = { ...r.row, verifier: true };
    const prompt = mod?.movedMessage(row, r.to.machine, "go") ?? "";
    expect(prompt).toStartWith("You are the Verifier");
    expect((await r.relocator().start(row, r.to, prompt)).ok).toBe(true);
    expect(r.worker.starts[0]?.req).toMatchObject({ verifier: true, project: row.project });
  });

  test.each([
    ["title", { connection: "c", title: " ", description: "d" }],
    ["description", { connection: "c", title: "t", description: "" }],
  ])("an empty %s is refused before the worker start", async (_name, brief) => {
    const r = rig({ "ls-remote --exit-code": { code: 0 } });
    const relocator = create({
      machines: {},
      transport: { exec: async () => err({ kind: "unknown-machine", machine: "x" }) },
      worker: r.worker,
      git: async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
      version: "1",
      cardText: () => ok(brief),
    });
    const res = await relocator.start(r.row, r.to, "go");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("A-1");
    expect(r.worker.starts).toHaveLength(0);
  });

  test("a failed card text read starts nothing", async () => {
    const r = rig({ "ls-remote --exit-code": { code: 0 } });
    const relocator = create({
      machines: {},
      transport: { exec: async () => err({ kind: "unknown-machine", machine: "x" }) },
      worker: r.worker,
      git: async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
      version: "1",
      cardText: () => err("card A-1 has no card text"),
    });
    const res = await relocator.start(r.row, r.to, "go");
    expect(res.ok).toBe(false);
    expect(r.worker.starts).toHaveLength(0);
  });

  test("the message to the new machine names the card and its branch", () => {
    const r = rig();
    const text = mod?.movedMessage(r.row, "m2", "go") ?? "";
    expect(text).toContain("card A-1");
    expect(text).toContain("devd/A-1");
  });

  test.each([
    ["ls-remote --exit-code", "fatal: could not read from remote repository"],
    ["fetch origin", "fatal: Authentication failed"],
  ])("a %s error starts nothing and makes no worktree", async (key, text) => {
    const r = rig({
      "ls-remote --exit-code": { code: 0 },
      [key]: { code: key.startsWith("ls") ? 128 : 1, err: text },
    });
    const res = await r.relocator().start(r.row, r.to, "go");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(text);
    expect(r.worker.starts).toHaveLength(0);
    expect(ran(r.calls, "worktree")).toHaveLength(0);
    expect(existsSync(r.path)).toBe(false);
  });

  test("a failed worktree creation removes the partial worktree and starts nothing", async () => {
    const r = rig({
      "ls-remote --exit-code": { code: 0 },
      "worktree add": { code: 128, err: "fatal: disk full" },
    });
    const res = await r.relocator().start(r.row, r.to, "go");
    expect(res.ok).toBe(false);
    expect(r.worker.starts).toHaveLength(0);
    const removed = ran(r.calls, "worktree").find((c) => c.args[1] === "remove");
    expect(removed?.args).toEqual(["worktree", "remove", "--force", r.path]);
    expect(ran(r.calls, "branch")[0]?.args).toEqual(["branch", "-D", "devd/A-1"]);
    expect(existsSync(join(r.path, "partial.txt"))).toBe(false);
    expect(existsSync(r.path)).toBe(false);
  });

  test("a cleanup that fails is reported, not hidden", async () => {
    const r = rig({
      "ls-remote --exit-code": { code: 0 },
      "worktree add": { code: 128, err: "fatal: disk full" },
      "worktree remove": { code: 1, err: "fatal: locked" },
    });
    const res = await r.relocator().start(r.row, r.to, "go");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("the partial worktree may remain");
  });

  test.each([
    ["a failed start", failedReply("claude would not launch")],
    ["a start that was not run", notRun()],
  ])("%s removes the worktree", async (_name, answer) => {
    const r = rig({ "ls-remote --exit-code": { code: 0 } });
    const res = await r.relocator(fakeWorker([answer])).start(r.row, r.to, "go");
    expect(res.ok).toBe(false);
    expect(existsSync(r.path)).toBe(false);
    expect(ran(r.calls, "branch")).toHaveLength(1);
  });

  test("an uncertain start stops the session, then removes the worktree", async () => {
    const r = rig({ "ls-remote --exit-code": { code: 0 } });
    const stops: string[] = [];
    const w = {
      ...fakeWorker([noAnswer()]),
      stop: async (_a: string, id: string) => {
        stops.push(id);
        const result: "stopped" = "stopped";
        return ok({ result, session_id: id, name: "n" });
      },
    };
    const res = await r.relocator(w).start(r.row, r.to, "go");
    expect(res.ok).toBe(false);
    expect(stops).toEqual([r.row.session_id]);
    expect(existsSync(r.path)).toBe(false);
  });

  test("an uncertain start whose session cannot be stopped keeps the worktree and says so", async () => {
    const r = rig({ "ls-remote --exit-code": { code: 0 } });
    const w = { ...fakeWorker([noAnswer()]), stop: async () => noAnswer() };
    const res = await r.relocator(w).start(r.row, r.to, "go");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("may be running there");
    expect(existsSync(r.path)).toBe(true);
    expect(ran(r.calls, "branch")).toHaveLength(0);
  });
});

describe("the warning about the old worktree", () => {
  test("uncommitted-only work names the old host and path", async () => {
    const r = rig({
      "status --porcelain": { code: 0, out: " M a.txt\n" },
      "rev-list --count": { code: 0, out: "0\n" },
    });
    const warnings = await r.relocator().oldWork(r.row);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("uncommitted work");
    expect(warnings[0]).toContain(`hq:${r.old}`);
  });

  test("committed but unpushed work names the old host and path", async () => {
    const r = rig({
      "status --porcelain": { code: 0, out: "" },
      "rev-list --count": { code: 0, out: "2\n" },
    });
    const warnings = await r.relocator().oldWork(r.row);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("unpushed commits");
    expect(warnings[0]).toContain(`hq:${r.old}`);
  });

  test("a clean, pushed worktree gives no warning", async () => {
    const r = rig({ "rev-list --count": { code: 0, out: "0\n" } });
    expect(await r.relocator().oldWork(r.row)).toEqual([]);
  });

  test("a git error is reported, not taken as clean", async () => {
    const r = rig();
    const failing = create({
      machines: {},
      transport: { exec: async () => err({ kind: "unknown-machine", machine: "x" }) },
      worker: r.worker,
      git: async () => err("git is gone"),
      version: "1",
      cardText: () => err("none"),
    });
    const warnings = await failing.oldWork(r.row);
    expect(warnings.join(" ")).toContain("could not check the old worktree");
  });
  /** The main checkout of the old worktree gets a repo config that names the test report. */
  const withReport = (status: string) => {
    const r = rig({
      "status --porcelain": { code: 0, out: status },
      "rev-list --count": { code: 0, out: "0\n" },
    });
    const root = join(r.old, "..", "..", "..");
    mkdirSync(join(root, ".devd"), { recursive: true });
    const config = { lint: ["true"], test: ["true"], test_report: ".devd-test-report.xml" };
    writeFileSync(join(root, ".devd", "config.json"), JSON.stringify(config));
    return r;
  };

  test("only the untracked test report gives no warning, and each untracked file is listed", async () => {
    const r = withReport("?? .devd-test-report.xml\n");
    expect(await r.relocator().oldWork(r.row)).toEqual([]);
    const status = r.calls.find((c) => c.args[0] === "status");
    expect(status?.args).toEqual(["status", "--porcelain", "--untracked-files=all"]);
  });

  test("a worktree outside the standard layout reads the config of its recorded clone", async () => {
    const r = rig({
      "status --porcelain": { code: 0, out: "?? .devd-test-report.xml\n" },
      "rev-list --count": { code: 0, out: "0\n" },
    });
    const clone = tempDir();
    mkdirSync(join(clone, ".devd"), { recursive: true });
    const config = { lint: ["true"], test: ["true"], test_report: ".devd-test-report.xml" };
    writeFileSync(join(clone, ".devd", "config.json"), JSON.stringify(config));
    const elsewhere = join(tempDir(), "A-1");
    mkdirSync(elsewhere, { recursive: true });
    const row = { ...r.row, cwd: elsewhere, clone_root: clone };
    expect(await r.relocator().oldWork(row)).toEqual([]);
  });

  test("the test report and an untracked other.txt warn about uncommitted work", async () => {
    const r = withReport("?? .devd-test-report.xml\n?? other.txt\n");
    const warnings = await r.relocator().oldWork(r.row);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("uncommitted work");
  });
});
