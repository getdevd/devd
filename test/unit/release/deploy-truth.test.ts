import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { releaseCommand } from "../../../src/cli/release.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Deployment } from "../../../src/pmv/landed-env.ts";
import { dueDecision } from "../../../src/tick/deploy-run.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { C1, C2, world } from "../../helpers/verify-landed-world.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const TAG = "1".repeat(40);
const INSTALLED: { name: string; installed: true } = { name: "devd", installed: true };

/** The new functions, loaded here so that a base without them fails by assertion. */
async function loadDeployed() {
  const mod = await import("../../../src/cli/tick.ts");
  expect(typeof mod.hqCommitDeployed).toBe("function");
  return mod.hqCommitDeployed;
}

async function loadDescribe() {
  const mod = await import("../../../src/tick/verify-landed.ts");
  expect(typeof mod.describeEnvironment).toBe("function");
  return mod.describeEnvironment;
}

/** What a scripted git does; the defaults are a repo that holds the tag and the commit. */
type Script = {
  tagBefore?: boolean;
  tagAfter?: boolean;
  peel?: { code: number; out: string } | "error";
  showRef?: "error";
  commitBefore?: number;
  commitAfter?: number;
  merge?: number;
  fetch?: number | "error";
};

/** A git that answers as `s` says and records each call. */
function scripted(s: Script) {
  const calls: string[][] = [];
  const fetched = { tags: false, origin: false };
  const reply = (code: number, out = "", errText = "") =>
    ok({ exitCode: code, stdout: out, stderr: errText });
  const fetch = (rest: readonly string[]) => {
    fetched[rest[0] === "--tags" ? "tags" : "origin"] = true;
    if (s.fetch === "error") return err("spawn failed");
    return reply(s.fetch ?? 0, "", s.fetch === undefined ? "" : "fetch refused\nsecond line");
  };
  const showRef = () => {
    if (s.showRef === "error") return err("spawn failed");
    return reply((fetched.tags ? (s.tagAfter ?? true) : (s.tagBefore ?? true)) ? 0 : 1);
  };
  const peel = () => {
    if (s.peel === "error") return err("spawn failed");
    const p = s.peel ?? { code: 0, out: TAG };
    return reply(p.code, p.out);
  };
  const handlers: Record<string, (rest: readonly string[]) => ReturnType<GitRunner>> = {
    fetch: async (rest) => fetch(rest),
    "show-ref": async () => showRef(),
    "rev-parse": async (rest) =>
      rest.some((a) => a.startsWith("refs/tags/"))
        ? peel()
        : reply(fetched.origin ? (s.commitAfter ?? 0) : (s.commitBefore ?? 0)),
    "merge-base": async () => reply(s.merge ?? 0, "", s.merge === 128 ? "fatal: bad object" : ""),
  };
  const git: GitRunner = async (req) => {
    const [cmd = "", ...rest] = req.args;
    calls.push([...req.args]);
    const handler = handlers[cmd];
    if (handler === undefined) throw new Error(`unexpected git ${cmd}`);
    return handler(rest);
  };
  const count = (cmd: string, arg?: string) =>
    calls.filter((c) => c[0] === cmd && (arg === undefined || c[1] === arg)).length;
  return { git, calls, count };
}

const ask = (s: Script, commit = A) => {
  const g = scripted(s);
  return { g, answer: loadDeployed().then((d) => d(g.git)("/r", commit, "0.9.651")) };
};

describe("commitDeployed", () => {
  test("yes when the tag holds the commit, no when it does not", async () => {
    expect(await ask({ merge: 0 }).answer).toEqual({ shown: "yes", tagCommit: TAG });
    expect(await ask({ merge: 1 }).answer).toEqual({ shown: "no", tagCommit: TAG });
  });

  test("a commit that is missing is fetched once, then read again", async () => {
    const r = ask({ commitBefore: 1, commitAfter: 0 });
    expect(await r.answer).toEqual({ shown: "yes", tagCommit: TAG });
    expect(r.g.count("fetch", "origin")).toBe(1);
  });

  test("a commit that is still missing is unknown, and a second ask makes no second fetch", async () => {
    const g = scripted({ commitBefore: 1, commitAfter: 1 });
    const deployed = (await loadDeployed())(g.git);
    const want: Deployment = { shown: "unknown", reason: `commit ${A} missing from the repo` };
    expect(await deployed("/r", A, "0.9.651")).toEqual(want);
    expect(await deployed("/r", A, "0.9.651")).toEqual(want);
    expect(g.count("fetch", "origin")).toBe(1);
  });

  test("an absent tag is fetched once; present after it, the commit is read", async () => {
    const r = ask({ tagBefore: false, tagAfter: true });
    expect(await r.answer).toEqual({ shown: "yes", tagCommit: TAG });
    expect(r.g.count("fetch", "--tags")).toBe(1);
  });

  test("a tag that stays absent is unknown: no tag", async () => {
    const r = ask({ tagBefore: false, tagAfter: false });
    expect(await r.answer).toEqual({ shown: "unknown", reason: "no tag v0.9.651" });
    expect(r.g.count("fetch", "--tags")).toBe(1);
  });

  test("a tag that cannot be peeled is a git failure, with no fetch", async () => {
    const r = ask({ peel: { code: 1, out: "" } });
    const got = await r.answer;
    expect(got.shown).toBe("unknown");
    expect(got).toMatchObject({ reason: expect.stringContaining("git failed:") });
    expect(r.g.count("fetch")).toBe(0);
  });

  test("a failed tag lookup is a git failure, not a missing tag", async () => {
    const got = await ask({ showRef: "error" }).answer;
    expect(got).toEqual({ shown: "unknown", reason: "git failed: spawn failed" });
  });

  test("a merge-base failure with both commits present is a git failure, with no fetch", async () => {
    const r = ask({ merge: 128 });
    expect(await r.answer).toEqual({ shown: "unknown", reason: "git failed: fatal: bad object" });
    expect(r.g.count("fetch")).toBe(0);
  });

  test("a failing fetch is a git failure with the first line of its error", async () => {
    const got = await ask({ commitBefore: 1, fetch: 1 }).answer;
    expect(got).toEqual({ shown: "unknown", reason: "git failed: fetch refused" });
  });

  test("an exit other than 0 or 1 from the commit lookup is a git failure, not missing", async () => {
    const r = ask({ commitBefore: 128 });
    const got = await r.answer;
    expect(got).toMatchObject({ shown: "unknown", reason: expect.stringContaining("git failed:") });
    expect(r.g.count("fetch")).toBe(0);
  });
});

/** The installed version reads 0.9.651; the tag of each version holds the commits listed for it. */
function skew(held: Record<string, string[]>, read: string | null = "0.9.651") {
  const asked: string[] = [];
  const deployed = async (_repo: string, commit: string, version: string): Promise<Deployment> => {
    asked.push(version);
    const tag = held[version];
    if (tag === undefined) return { shown: "unknown", reason: `no tag v${version}` };
    return { shown: tag.includes(commit) ? "yes" : "no", tagCommit: TAG };
  };
  return { deployed, installedVersion: async () => read, asked };
}

describe("the spawn gate reads the installed version", () => {
  test("a landing the installed tag holds starts the verifier, though the process tag lacks it", async () => {
    const w = world(
      C1,
      INSTALLED,
      undefined,
      { card: "A-1", project: "p" },
      { version: "0.9.650" },
    );
    const s = skew({ "0.9.650": [], "0.9.651": [C1] });
    Object.assign(w.ctx.seams, s);
    w.engineer();
    w.land(C1);
    await w.run();
    expect(w.spawned).toHaveLength(1);
    const prompt = w.spawned[0]?.at(-1) ?? "";
    expect(prompt).toContain("0.9.651");
    expect(prompt).toContain(
      `Deploy check (exit 0 means deployed): \`devd release status --project p --commit ${C1}\``,
    );
    expect(new Set(s.asked)).toEqual(new Set(["0.9.651"]));
    expect(w.store.cardEventsOfKind("A-1", "verify.waits")).toHaveLength(0);
  });

  test("an unreadable installed version is unknown: the card waits", async () => {
    const w = world(
      C1,
      INSTALLED,
      undefined,
      { card: "A-1", project: "p" },
      { version: "0.9.650" },
    );
    Object.assign(w.ctx.seams, skew({ "0.9.650": [C1] }, null));
    w.engineer();
    w.land(C1);
    await w.run();
    expect(w.spawned).toHaveLength(0);
    expect(w.store.cardEventsOfKind("A-1", "verify.waits")).toHaveLength(1);
  });

  test("the process tag holds the commit and the installed tag does not: the card waits once", async () => {
    const w = world(
      C1,
      INSTALLED,
      undefined,
      { card: "A-1", project: "p" },
      { version: "0.9.650" },
    );
    Object.assign(w.ctx.seams, skew({ "0.9.650": [C1], "0.9.651": [] }));
    w.engineer();
    w.land(C1);
    await w.run();
    await w.run();
    expect(w.spawned).toHaveLength(0);
    expect(w.store.cardEventsOfKind("A-1", "verify.waits")).toHaveLength(1);
  });

  test("a web environment keeps its version page and never asks the deploy check", async () => {
    const w = world(C1);
    Object.assign(w.ctx.seams, {
      deployed: async () => {
        throw new Error("a web environment must not call the deploy check");
      },
    });
    w.engineer();
    w.land(C1);
    await w.run();
    expect(w.spawned).toHaveLength(1);
  });
});

describe("the verifier is told the deploy check", () => {
  test("describeEnvironment names the installed version and the check line", async () => {
    const describeEnvironment = await loadDescribe();
    const text = describeEnvironment(INSTALLED, "0.9.651", [], A, "devd");
    expect(text).toContain("version 0.9.651");
    expect(text).toContain(
      `Deploy check (exit 0 means deployed): \`devd release status --project devd --commit ${A}\``,
    );
  });

  test("roles/verifier.md names the command and says a run record is no evidence", () => {
    const role = readFileSync(join(import.meta.dir, "../../../roles/verifier.md"), "utf8");
    expect(role).toContain("devd release status --project <p> --commit <landed commit>");
    expect(role).toContain("`devd release run` record is not evidence of a deploy");
  });
});

/** A project p with one landed card at A, a stale release record, and no deploy.result unless asked. */
function dueWorld(o: { installed: boolean; verdict?: "PASS" }) {
  const repo = tempDir();
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["l"],
      test: ["t"],
      test_report: "r.xml",
      default_branch: "main",
      release: { mode: "auto", staging_command: ["deploy"] },
      ...(o.installed ? { pmv_environment: INSTALLED } : {}),
    }),
  );
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.saveCardText({
    card_id: LinearId.parse("C-20"),
    connection: "c",
    title: "t",
    description:
      "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: live\n",
    saved_at: 1,
  });
  store.finishLanding({
    card_id: CardId.parse("C-20"),
    commit: A,
    repo,
    merge_time: 50,
    card_class: "1-3",
    connection: "c",
  });
  store.appendEvent("release.started", { project: "p", commit: B, ask: 0, run: "r-1" });
  if (o.verdict === "PASS")
    store.recordPmvVerdict(
      {
        card_id: CardId.parse("C-20"),
        commit_sha: A,
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
      },
      { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
    );
  const decide = (seams: Parameters<typeof dueDecision>[0]["seams"]) =>
    dueDecision(
      { store, seams: { commitsAfter: async () => 1, descends: async () => true, ...seams } },
      "p",
      { repo, afterCommits: 100 },
      A,
    );
  return { store, decide };
}

const held = async (): Promise<Deployment> => ({ shown: "yes", tagCommit: TAG });
const notHeld = async (): Promise<Deployment> => ({ shown: "no", tagCommit: TAG });
const version = async () => "0.9.651";

describe("the release due rule reads the installed tag", () => {
  test("a card the installed tag holds is deployed, whatever the release record says", async () => {
    const w = dueWorld({ installed: true });
    const due = await w.decide({ deployed: held, installedVersion: version });
    expect(due.notWaiting).toEqual([{ card: "C-20", reason: "deployed" }]);
    expect(due.waiting).toEqual([]);
    expect(due.due).toBe(false);
  });

  test("a card the installed tag lacks waits, also after a deploy result for a descendant", async () => {
    const w = dueWorld({ installed: true });
    w.store.appendDeployResultOnce({ project: "p", commit: B, attempt: 1, exit: 0, output: "o" });
    for (const deployed of [
      notHeld,
      async (): Promise<Deployment> => ({ shown: "unknown", reason: "x" }),
    ]) {
      const due = await w.decide({ deployed, installedVersion: version });
      expect(due.waiting).toEqual(["C-20"]);
      expect(due).toMatchObject({ due: true, reason: "card-waits" });
    }
    const unreadable = await w.decide({ deployed: held, installedVersion: async () => null });
    expect(unreadable.waiting).toEqual(["C-20"]);
  });

  test("a PASS verdict keeps the card out of waiting in both cases", async () => {
    const w = dueWorld({ installed: true, verdict: "PASS" });
    for (const deployed of [held, notHeld]) {
      const due = await w.decide({ deployed, installedVersion: version });
      expect(due.notWaiting).toEqual([{ card: "C-20", reason: "verdict" }]);
    }
  });

  test("a project with no installed environment keeps the deploy.result rule", async () => {
    const w = dueWorld({ installed: false });
    w.store.appendDeployResultOnce({ project: "p", commit: B, attempt: 1, exit: 0, output: "o" });
    const due = await w.decide({ deployed: notHeld, installedVersion: version });
    expect(due.notWaiting).toEqual([{ card: "C-20", reason: "deployed" }]);
  });
});

/** `devd release status` with a stale run record R, the installed version and a scripted git. */
function statusWorld(o: { installed: boolean; version: string | null; script: Script }) {
  const repo = tempDir();
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["l"],
      test: ["t"],
      test_report: "r.xml",
      ...(o.installed ? { pmv_environment: INSTALLED } : {}),
    }),
  );
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", projects: { p: { repo } } }),
  );
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const R = "9".repeat(40);
  opened.value.appendEvent("release.started", {
    project: "p",
    commit: R,
    ask: 0,
    run: "r-7f7218c1",
  });
  opened.value.appendEvent("release.finished", { run: "r-7f7218c1", report: "v0.9.522" });
  opened.value.close();
  const g = scripted(o.script);
  let out = "";
  const deps: CliDeps = {
    clock,
    env: childEnv(home, { DEVD_ROLE: "tl" }),
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: () => {
      throw new Error("never");
    },
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("never");
    },
    git: () => g.git,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
    exec: async () =>
      ok({
        pid: 1,
        exitCode: o.version === null ? 1 : 0,
        signal: null,
        timedOut: false,
        stdout: o.version === null ? "" : `${o.version}\nbuilt: 2026-12-16\n`,
        stderr: "",
        truncated: false,
        durationMs: 1,
      }),
  };
  const status = async (...extra: string[]) => {
    out = "";
    const code = await releaseCommand(["status", "--project", "p", ...extra], deps);
    return { code, lines: out.split("\n").filter((l) => l !== "") };
  };
  return { status, g };
}

const OLD = `p: run r-7f7218c1 commit ${"9".repeat(40)} finished`;

describe("devd release status --commit", () => {
  test("held: the old line, then deployed yes, exit 0", async () => {
    const w = statusWorld({ installed: true, version: "0.9.651", script: { merge: 0 } });
    const r = await w.status("--commit", A);
    expect(r.code).toBe(0);
    expect(r.lines).toEqual([
      OLD,
      `deployed yes: installed 0.9.651, tag commit ${TAG}, holds ${A}`,
    ]);
  });

  test("not held: deployed no, exit 1, whatever the stale record says", async () => {
    const w = statusWorld({ installed: true, version: "0.9.651", script: { merge: 1 } });
    const r = await w.status("--commit", B);
    expect(r.code).toBe(1);
    expect(r.lines).toEqual([
      OLD,
      `deployed no: installed 0.9.651, tag commit ${TAG}, does not hold ${B}`,
    ]);
  });

  test("each unknown has its reason and exit 2", async () => {
    const cases: [Parameters<typeof statusWorld>[0], string][] = [
      [
        { installed: true, version: "0.9.651", script: { commitBefore: 1, commitAfter: 1 } },
        `commit ${A} missing from the repo`,
      ],
      [{ installed: true, version: null, script: {} }, "installed version unreadable"],
      [
        { installed: true, version: "0.9.651", script: { tagBefore: false, tagAfter: false } },
        "no tag v0.9.651",
      ],
      [
        { installed: true, version: "0.9.651", script: { commitBefore: 1, fetch: 1 } },
        "git failed: fetch refused",
      ],
      [{ installed: true, version: "0.9.651", script: { merge: 2 } }, "git failed: exit 2"],
      [{ installed: false, version: "0.9.651", script: {} }, "no installed environment"],
    ];
    for (const [o, why] of cases) {
      const r = await statusWorld(o).status("--commit", A);
      expect(r.code).toBe(2);
      expect(r.lines).toEqual([OLD, `deployed unknown: ${why}`]);
    }
  });

  test("without --commit the output is the old line alone and git is not run", async () => {
    const w = statusWorld({ installed: true, version: "0.9.651", script: {} });
    const r = await w.status();
    expect(r).toEqual({ code: 0, lines: [OLD] });
    expect(w.g.calls).toHaveLength(0);
  });
});

test("the fixtures name the commits the world helper exports", () => {
  expect(C2).not.toBe(C1);
});
