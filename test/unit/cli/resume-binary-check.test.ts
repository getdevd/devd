import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "../../../src/cli/deps.ts";
import { resumeCommand } from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { HQ } from "../../../src/sessions/spawn.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const RUNNING = "0.8.61";

/** Two gone sessions: MOX-1 on HQ, MOX-2 on another machine; a probe that prints `onPath`. */
function setup(onPath: { exitCode: number; output: string }, logProbe = false) {
  const home = tempDir("devd-resume-binary-");
  mkdirSync(join(home, ".devd"));
  const logPath = join(home, "custom.log");
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-sonnet-5-5",
      projects: { p: { repo: "/r/o/one" } },
      log_path: logPath,
    }),
  );
  const worktree = join(home, "wt");
  mkdirSync(worktree);
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const sessions: [string, string][] = [
    ["MOX-1", HQ],
    ["MOX-2", "example-vm-5"],
  ];
  for (const [name, machine] of sessions) {
    store.insertSession({
      session_id: `id-${name}`,
      name,
      role: "tl",
      card_id: null,
      project: "p",
      machine,
      runtime: "fake",
      handle: `id-${name}`,
      cwd: worktree,
      status: "gone",
      started_at: 1_000,
    });
  }
  store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "id-MOX-1",
    text: "pending work",
  });
  const runner = new StubRunner();
  const probed: string[] = [];
  const { factory } = fakeFactory({});
  async function run(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      probe: fakeProbe({
        devdVersion: async (_env, probeDeps) => {
          if (logProbe)
            probeDeps.logger.log({ kind: "message", level: "info", text: "version probe" });
          probed.push("devd --version");
          return onPath;
        },
      }),
      version: RUNNING,
      tracker: factory,
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: () => {
        throw new Error("not used");
      },
      runner: () => runner,
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
    };
    const code = await resumeCommand(argv, deps);
    return { code, out, err };
  }
  return { store, runner, probed, run, home, logPath };
}

describe("resume checks the devd on the session PATH", () => {
  test("an older devd refuses the resume and names the fix", async () => {
    const t = setup({ exitCode: 0, output: "0.8.60" });
    const before = t.store.getSession("id-MOX-1");
    const messages = t.store.messagesOf(["id-MOX-1"]);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.acked_at).toBeNull();
    const res = await t.run(["MOX-1"]);
    expect(res.code).toBe(EXIT_FAIL);
    expect(res.err.startsWith("devd resume: refused, nothing was resumed:")).toBe(true);
    expect(res.err).toContain(
      "devd-binary: devd on the session PATH is 0.8.60, but the running devd is 0.8.61",
    );
    expect(res.err).toContain("\n    fix: scripts/install.sh 0.8.61");
    expect(t.runner.resumes).toHaveLength(0);
    expect(t.store.getSession("id-MOX-1")).toEqual(before);
    expect(t.store.messagesOf(["id-MOX-1"])).toEqual(messages);
    expect(t.runner.stops).toEqual([]);
    expect(t.runner.detached).toEqual([]);
  });

  test("the version probe uses the configured log path", async () => {
    const t = setup({ exitCode: 0, output: "0.8.60" }, true);
    expect((await t.run(["MOX-1"])).code).toBe(EXIT_FAIL);
    expect(readFileSync(t.logPath, "utf8")).toContain("version probe");
    // The default log holds no version probe; it holds only the store_open lines.
    const home = join(t.home, ".devd", "devd.log");
    expect(existsSync(home) ? readFileSync(home, "utf8") : "").not.toContain("version probe");
  });

  test("a matching devd resumes the session", async () => {
    const t = setup({ exitCode: 0, output: RUNNING });
    const res = await t.run(["MOX-1"]);
    expect(res.code).toBe(EXIT_OK);
    expect(t.runner.resumes).toEqual(["id-MOX-1"]);
  });

  test("a devd that does not run refuses the resume", async () => {
    const t = setup({ exitCode: 127, output: "" });
    const messages = t.store.messagesOf(["id-MOX-1"]);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.acked_at).toBeNull();
    const res = await t.run(["MOX-1"]);
    expect(res.code).toBe(EXIT_FAIL);
    expect(res.err).toContain("devd-binary: devd on the session PATH gave: exit 127: no output");
    expect(t.store.messagesOf(["id-MOX-1"])).toEqual(messages);
    expect(t.runner.resumes).toHaveLength(0);
  });

  test("no session argument is a usage error and runs no probe", async () => {
    const t = setup({ exitCode: 0, output: RUNNING });
    const res = await t.run([]);
    expect(res.code).toBe(EXIT_USAGE);
    expect(res.err).toContain("usage: devd resume");
    expect(t.probed).toEqual([]);
  });

  test("a session on another machine runs no check", async () => {
    const t = setup({ exitCode: 0, output: "0.8.60" });
    const res = await t.run(["MOX-2"]);
    expect(res.code).toBe(EXIT_FAIL);
    expect(res.err).toContain("example-vm-5");
    expect(t.probed).toEqual([]);
    expect(res.err).not.toContain("devd-binary");
  });

  test("an unknown session gives the not-found text and runs no probe", async () => {
    const t = setup({ exitCode: 0, output: "0.8.60" });
    const res = await t.run(["MOX-9"]);
    expect(res.code).toBe(EXIT_FAIL);
    expect(res.err).toBe("devd resume: no session named MOX-9\n");
    expect(t.probed).toEqual([]);
  });
});
