import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Reply = { exit: number; stdout?: string; stderr?: string };

function setup(replies: Record<string, Reply>) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({}));
  const calls: RunRequest[] = [];
  const clock = new FakeClock(5_000);
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...env },
      cwd: "/src-repo",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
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
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
      exec: async (req) => {
        calls.push(req);
        const key = req.cmd === "git" ? "git" : (req.args ?? []).join(" ");
        const r = replies[key] ?? { exit: 0 };
        return ok({
          pid: 1,
          exitCode: r.exit,
          signal: null,
          timedOut: false,
          stdout: r.stdout ?? "",
          stderr: r.stderr ?? "",
          truncated: false,
          durationMs: 1,
        });
      },
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  function events() {
    const store = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!store.ok) throw new Error(store.error.kind);
    try {
      return store.value.eventsOfKind("matrix.run").map((e) => e.data);
    } finally {
      store.value.close();
    }
  }
  return { cli, calls, events, home, clock };
}

const RUN = ["matrix", "run", "0.8.24", "--attempt", "a1"];
const MATRIX = "run test:live:tl-matrix";

describe("devd matrix run", () => {
  test("uses the session project's source, ahead of conflicting environment", async () => {
    const t = setup({});
    writeFileSync(
      join(t.home, ".devd", "config.json"),
      JSON.stringify({
        projects: { p: { repo: "/project-p" }, q: { repo: "/project-q" } },
      }),
    );
    const store = Store.open(join(t.home, ".devd", "devd.db"), t.clock);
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
      cwd: "/project-p",
      status: "running",
      started_at: 1,
    });
    store.value.close();
    const result = await t.cli(RUN, { DEVD_SESSION_ID: "tl-p", DEVD_PROJECT: "q" });
    expect(result.code).toBe(0);
    expect(t.calls[0]?.args?.at(-2)).toBe("/project-p");
  });

  test("runs clone, install, matrix in order and records the counts", async () => {
    const t = setup({
      [MATRIX]: {
        exit: 1,
        stdout: "bun test v1.x\n\n 7 pass\n 1 fail\n",
        stderr: "matrix-stderr-line\n",
      },
    });
    const res = await t.cli(RUN);
    expect(res.code).toBe(1);
    const [clone, install, matrix] = t.calls;
    expect(clone?.args?.slice(0, 4)).toEqual(["clone", "--branch", "v0.8.24", "--depth"]);
    const dir = clone?.args?.at(-1);
    expect(clone?.args?.at(-2)).toBe("/src-repo");
    expect(install).toMatchObject({ cmd: "bun", args: ["install"], cwd: dir });
    expect(matrix).toMatchObject({ cmd: "bun", args: ["run", "test:live:tl-matrix"], cwd: dir });
    expect(t.calls).toHaveLength(3);
    expect(t.events()).toHaveLength(1);
    const [event] = t.events();
    expect(event).toMatchObject({
      version: "0.8.24",
      attempt: "a1",
      passed: 7,
      failed: 1,
      exit: 1,
    });
    const saved = readFileSync(String(event?.output), "utf8");
    expect(saved).toContain("bun test v1.x\n\n 7 pass\n 1 fail\n");
    expect(saved).toContain("matrix-stderr-line");
    for (const call of t.calls) expect(call.maxOutputBytes).toBeGreaterThan(1024 * 1024);
  });

  test("a summary with no fail line, and output with no summary", async () => {
    const a = setup({ [MATRIX]: { exit: 0, stdout: " 8 pass\n" } });
    expect((await a.cli(RUN)).code).toBe(0);
    expect(a.events()).toHaveLength(1);
    expect(a.events()[0]).toMatchObject({ passed: 8, failed: 0, exit: 0 });
    const b = setup({ [MATRIX]: { exit: 137, stdout: "starting\n" } });
    await b.cli(RUN);
    expect(b.events()).toHaveLength(1);
    expect(b.events()[0]).toMatchObject({
      version: "0.8.24",
      attempt: "a1",
      passed: 0,
      failed: 0,
      exit: 137,
    });
  });

  test("a failed install skips the matrix", async () => {
    const t = setup({ install: { exit: 3, stdout: "install-out\n", stderr: "install broke\n" } });
    await t.cli(RUN);
    expect(t.calls.map((c) => c.args?.[0])).toEqual(["clone", "install"]);
    expect(t.events()).toHaveLength(1);
    const [event] = t.events();
    expect(event).toMatchObject({
      version: "0.8.24",
      attempt: "a1",
      passed: 0,
      failed: 0,
      exit: 3,
    });
    expect(readFileSync(String(event?.output), "utf8")).toContain("install-out\ninstall broke\n");
  });

  test("a failed clone runs nothing else", async () => {
    const t = setup({ git: { exit: 128, stdout: "clone-out\n", stderr: "no such tag\n" } });
    await t.cli(RUN);
    expect(t.calls).toHaveLength(1);
    expect(t.events()).toHaveLength(1);
    const [event] = t.events();
    expect(event).toMatchObject({
      version: "0.8.24",
      attempt: "a1",
      passed: 0,
      failed: 0,
      exit: 128,
    });
    expect(readFileSync(String(event?.output), "utf8")).toContain("clone-out\nno such tag\n");
  });

  test("bad usage exits 2 and records nothing", async () => {
    const t = setup({});
    for (const argv of [
      ["matrix", "run", "0.8.24"],
      ["matrix", "run", "--attempt", "a1"],
      ["matrix", "--attempt", "a1"],
    ]) {
      const res = await t.cli(argv);
      expect(res.code).toBe(2);
      expect(res.err).toContain("usage: devd matrix run");
    }
    expect(t.calls).toHaveLength(0);
    expect(t.events()).toEqual([]);
  });
});
