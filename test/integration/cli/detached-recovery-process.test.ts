import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
// hygiene-allow real-clock: bounded polling observes a separate real process.
import { FakeClock, systemClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { POINTER_PUSHED } from "../../../src/sessions/lifecycle.ts";
import { buildHostBinary, execHeld, writeStubs } from "../../helpers/cli.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const fixture = resolve(import.meta.dir, "../../fixtures/detached-recovery-entry.fixture.ts");

async function child(cmd: string, args: string[], env?: Record<string, string>, exitCode = 0) {
  const result = await run(
    // hygiene-allow real-deadline: bounds a real subprocess which should exit promptly.
    { cmd, args, env, purpose: "test detached recovery", timeoutMs: 15_000 },
    // hygiene-allow real-clock: bounded polling observes a separate real process.
    { clock: systemClock, logger: new MemoryLogger(systemClock) },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(result.value.exitCode).toBe(exitCode);
  return result.value;
}

async function waitForTargetedResume(home: string) {
  const resumePath = join(home, "resume.json");
  const recoveryPath = join(home, "recovery-result.json");
  // hygiene-allow real-clock: bounded polling observes a separate real process.
  const deadline = systemClock.now() + 10_000;
  // hygiene-allow real-clock: bounded polling observes a separate real process.
  while ((!existsSync(resumePath) || !existsSync(recoveryPath)) && systemClock.now() < deadline)
    await systemClock.sleep(20);
  expect(existsSync(resumePath)).toBe(true);
  expect(existsSync(recoveryPath)).toBe(true);
  return {
    resume: JSON.parse(readFileSync(resumePath, "utf8")),
    recovery: JSON.parse(readFileSync(recoveryPath, "utf8")),
  };
}

async function waitForLogMessage(log: string, message: string) {
  const end = systemClock.now() + 10_000;
  while (systemClock.now() < end) {
    if (existsSync(log) && readFileSync(log, "utf8").includes(message)) break;
    await systemClock.sleep(20);
  }
  expect(readFileSync(log, "utf8")).toContain(message);
}

type TestStore = Extract<ReturnType<typeof Store.open>, { ok: true }>["value"];

function insertSession(
  store: TestStore,
  home: string,
  session_id: string,
  name: string,
  role: "em" | "tl",
  project: string | null,
  status: "gone" | "running",
) {
  insertOpen(store, {
    session_id,
    name,
    role,
    card_id: null,
    project,
    machine: "hq",
    runtime: "fake",
    handle: session_id,
    cwd: home,
    status,
    started_at: 1,
  });
}

function seedEngineer(home: string) {
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const session = "00000000-0000-4000-8000-000000000003";
  insertOpen(store, {
    session_id: session,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "P",
    machine: "hq",
    runtime: "fake",
    handle: session,
    cwd: home,
    status: "gone",
    started_at: 1,
  });
  // The card holds the text that the tracker returns, with its PASS: the refresh changes nothing.
  specPass(store, "A-1", "Fresh tracker description", "Fresh tracker title");
  const id = store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "eng:A-1",
    text: "continue",
  });
  store.close();
  return id;
}

function seed(home: string, idleEm = false) {
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const emId = "00000000-0000-4000-8000-000000000001";
  const tlId = "00000000-0000-4000-8000-000000000002";
  insertSession(store, home, emId, "em", "em", null, idleEm ? "running" : "gone");
  insertSession(store, home, tlId, "tl:P", "tl", "P", "gone");
  if (idleEm) store.setIdleSince(emId, 1_000);
  const id = store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:P",
    to: "em",
    text: "hello",
  });
  const ackedId = store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:P",
    to: "em",
    text: "answered",
  });
  expect(store.ackMessages([ackedId], ["em"]).ok).toBe(true);
  store.close();
  return { id, ackedId };
}

async function exercise(relativeSource = false) {
  const home = tempDir("devd-detached-recovery-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "test" }));
  const { id, ackedId } = seed(home);
  for (const ignoredId of [ackedId, 999999]) {
    await child(process.execPath, [fixture, "tell-recover", String(ignoredId)], { HOME: home });
    expect(existsSync(join(home, "child-finished"))).toBe(true);
    expect(existsSync(join(home, "recovered.json"))).toBe(false);
    rmSync(join(home, "child-finished"));
  }
  writeFileSync(join(home, "fail-recovery"), "fail");
  await child(process.execPath, [fixture, "tell-recover", String(id)], { HOME: home });
  const log = readFileSync(join(home, ".devd", "devd.log"), "utf8");
  expect(log).toContain(`tell recovery failed for message ${id}`);
  expect(log).not.toContain("synthetic-sensitive-error");
  rmSync(join(home, "fail-recovery"));
  rmSync(join(home, "child-finished"));
  const hold = join(home, "hold");
  writeFileSync(hold, "hold");
  const entry = fixture;
  const args = [relativeSource ? relative(process.cwd(), entry) : entry, String(id)];
  await child(process.execPath, args, {
    HOME: home,
    PATH: "/nonexistent",
    DEVD_SESSION_ID: "caller",
    DEVD_SESSION_SECRET: "secret",
    ANTHROPIC_API_KEY: "synthetic",
    TEST_UNTRUSTED: "private",
  });
  expect(existsSync(join(home, "recovered.json"))).toBe(false);
  rmSync(hold);
  const marker = join(home, "recovered.json");
  // hygiene-allow real-clock: bounded polling observes a separate real process.
  const deadline = systemClock.now() + 10_000;
  // hygiene-allow real-clock: bounded polling observes a separate real process.
  while (!existsSync(marker) && systemClock.now() < deadline) await systemClock.sleep(20);
  expect(existsSync(marker)).toBe(true);
  const result = JSON.parse(readFileSync(marker, "utf8"));
  expect(result.address).toBe("em");
  expect(result.execPath).toBe(process.execPath);
  expect(result.home).toBe(home);
  expect(result.identityPresent).toBe(false);
  expect(result.credentialPresent).toBe(false);
  expect(result.extraPresent).toBe(false);
  const after = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1000));
  if (!after.ok) throw new Error(after.error.kind);
  expect(after.value.getMessage(id)?.acked_at).toBeNull();
  after.value.close();
}

describe("detached targeted recovery", () => {
  test("detached child pushes before it attempts inbox recovery", async () => {
    const home = tempDir("devd-detached-push-");
    mkdirSync(join(home, ".devd"));
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "test" }));
    const { id } = seed(home, true);
    writeFileSync(join(home, "expect-push"), "yes");
    await child(process.execPath, [fixture, "tell-recover", String(id)], { HOME: home });
    expect(readFileSync(join(home, "push-started"), "utf8")).toBe(
      `devd: new message ${id} from tl:P; run devd inbox`,
    );
    expect(existsSync(join(home, "recovery-before-push"))).toBe(false);
    expect(existsSync(join(home, "push-before-recovery"))).toBe(true);
    expect(existsSync(join(home, "recovered.json"))).toBe(true);
    const after = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1000));
    if (!after.ok) throw new Error(after.error.kind);
    expect(after.value.eventsOfKind(POINTER_PUSHED)).toHaveLength(1);
    after.value.close();
  }, 20_000);

  test("targeted Engineer recovery gets only its tracker key and refreshes before resume", async () => {
    const home = tempDir("devd-detached-engineer-recovery-");
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "test",
        connections: {
          one: {
            kind: "linear",
            workspace: "test",
            team: "A",
            api_key_env: "TRACKER_API_KEY",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { P: { repo: home, connection: "one" } },
      }),
    );
    const id = seedEngineer(home);
    const launched = await child(process.execPath, [fixture, String(id), "eng:A-1"], {
      HOME: home,
      PATH: "/usr/bin:/bin",
      TRACKER_API_KEY: "sentinel-tracker-key",
      ANTHROPIC_API_KEY: "never-pass-this",
      DEVD_SESSION_ID: "caller",
      DEVD_SESSION_SECRET: "caller-secret",
    });
    expect(launched.stdout + launched.stderr).not.toContain("sentinel-tracker-key");
    const { resume: result, recovery } = await waitForTargetedResume(home);
    expect(recovery.warnings).toEqual([]);
    expect(recovery.trackerCalls).toContainEqual({ op: "card", id: "A-1" });
    expect(result.title).toBe("Fresh tracker title");
    expect(result.description).toBe("Fresh tracker description");
    expect(result.usedExpectedKey).toBe(true);
    expect(result.argv).toEqual(["tell-recover", String(id)]);
    expect(result.argv.join(" ")).not.toContain("sentinel-tracker-key");
    expect(result.prompt).not.toContain("sentinel-tracker-key");
    expect(result.identityPresent).toBe(false);
    expect(result.otherCredentialPresent).toBe(false);
    const log = join(home, ".devd", "devd.log");
    if (existsSync(log)) expect(readFileSync(log, "utf8")).not.toContain("sentinel-tracker-key");
  }, 20_000);

  test("the recovery child keeps an Engineer's tell queued when its configured tracker key is missing", async () => {
    const home = tempDir("devd-detached-missing-tracker-key-");
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "test",
        connections: {
          one: {
            kind: "linear",
            workspace: "test",
            team: "A",
            api_key_env: "TRACKER_API_KEY",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { P: { repo: home, connection: "one" } },
      }),
    );
    const id = seedEngineer(home);
    const launched = await child(process.execPath, [fixture, "tell-recover", String(id)], {
      HOME: home,
      PATH: "/usr/bin:/bin",
      ANTHROPIC_API_KEY: "never-pass-this",
    });
    expect(launched.stdout + launched.stderr).not.toContain("TRACKER_API_KEY");
    expect(launched.stdout + launched.stderr).not.toContain("never-pass-this");
    const childStderr = join(home, "child-stderr.txt");
    const deadline = systemClock.now() + 10_000;
    while (!existsSync(childStderr) && systemClock.now() < deadline) await systemClock.sleep(20);
    const warning = readFileSync(childStderr, "utf8");
    expect(warning).toContain(
      "target tracker key is unavailable; set the configured key and run devd tick to resume",
    );
    expect(warning).not.toContain("never-pass-this");
    const log = join(home, ".devd", "devd.log");
    if (existsSync(log)) expect(readFileSync(log, "utf8")).not.toContain("never-pass-this");
    expect(existsSync(join(home, "resume.json"))).toBe(false);
    const after = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1000));
    if (!after.ok) throw new Error(after.error.kind);
    expect(after.value.getMessage(id)?.acked_at).toBeNull();
    expect(after.value.eventsOfKind("session.auto-resume")).toHaveLength(0);
    after.value.close();
  }, 20_000);

  test("real tell stays queued through tick recovery and missing tracker key", async () => {
    const home = tempDir("devd-tell-missing-tracker-key-");
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "test",
        connections: {
          one: {
            kind: "linear",
            workspace: "test",
            team: "A",
            api_key_env: "TRACKER_API_KEY",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        // The disk pause must not fire: the tick has to reach the resume it checks.
        machines: { hq: { slots: 4, disk: { critical_free_gib: 1 } } },
        projects: { P: { repo: home, connection: "one" } },
      }),
    );
    seedEngineer(home);
    const bin = join(home, "bin");
    writeStubs(bin, ["claude", "tmux"], home);
    const result = await child(
      process.execPath,
      [resolve(import.meta.dir, "../../../src/cli/main.ts"), "tell", "eng:A-1", "continue"],
      { HOME: home, PATH: bin, ANTHROPIC_API_KEY: "never-pass-this" },
    );
    const output = result.stdout + result.stderr;
    expect(result.stdout).toMatch(/^queued \d+\n$/);
    expect(result.stderr).toBe("");
    expect(output).not.toContain("TRACKER_API_KEY");
    expect(output).not.toContain("never-pass-this");
    const match = result.stdout.match(/^queued (\d+)$/m);
    expect(match).not.toBeNull();
    const messageId = match?.[1];
    if (messageId === undefined) throw new Error("queued message ID missing");
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1000));
    if (!opened.ok) throw new Error(opened.error.kind);
    const pending = opened.value.getMessage(Number(messageId));
    expect(pending).toMatchObject({
      type: "message",
      to_addr: "eng:A-1",
      text: "continue",
      acked_at: null,
    });
    expect(opened.value.eventsOfKind("session.auto-resume")).toHaveLength(0);
    opened.value.close();
    expect(existsSync(join(home, "resume.json"))).toBe(false);
    expect(existsSync(join(home, "claude.ran"))).toBe(false);
    expect(existsSync(join(home, "tmux.ran"))).toBe(false);
    const tick = await child(
      process.execPath,
      [resolve(import.meta.dir, "../../../src/cli/main.ts"), "tick"],
      { HOME: home, PATH: "/usr/bin:/bin", ANTHROPIC_API_KEY: "never-pass-this" },
      1,
    );
    expect(tick.stderr).toContain("could not be resumed");
    // The reason names the missing runtime. The Linux runner checks claude first; the macOS
    // runner starts tmux first, and /usr/bin:/bin has neither.
    expect(tick.stderr).toContain(
      process.platform === "darwin" ? "tmux: not found" : "claude cannot start",
    );
    expect(tick.stdout + tick.stderr).not.toContain("never-pass-this");
    const afterTick = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1000));
    if (!afterTick.ok) throw new Error(afterTick.error.kind);
    expect(afterTick.value.getMessage(Number(messageId))?.acked_at).toBeNull();
    expect(afterTick.value.eventsOfKind("session.auto-resume")).toHaveLength(0);
    afterTick.value.close();
    const legacy = await child(process.execPath, [fixture, "tell-recover", messageId], {
      HOME: home,
      PATH: "/usr/bin:/bin",
      ANTHROPIC_API_KEY: "never-pass-this",
    });
    const warning = readFileSync(join(home, "child-stderr.txt"), "utf8");
    expect(warning).toContain("target tracker key is unavailable");
    expect(legacy.stdout + legacy.stderr + warning).not.toContain("never-pass-this");
  }, 20_000);

  test("source entry survives its parent and retains only safe environment", async () => {
    await exercise();
  }, 20_000);
  test("relative source entry survives a changed child working directory", async () => {
    await exercise(true);
  }, 20_000);
  test("compiled entry continues recovery after its parent exits", async () => {
    const home = tempDir("devd-compiled-recovery-");
    mkdirSync(join(home, ".devd", "locks"), { recursive: true });
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "test" }));
    seed(home);
    const held = execHeld({
      cmd: process.execPath,
      args: [fixture, "hold-lock"],
      env: { HOME: home },
      purpose: "hold disposable recovery lock",
      // hygiene-allow real-deadline: bounds the holder if the test fails before release.
      timeoutMs: 15_000,
    });
    let recoveryPid: number | undefined;
    try {
      const ready = join(home, "lock-ready");
      const deadline = systemClock.now() + 5000;
      while (!existsSync(ready) && systemClock.now() < deadline) await systemClock.sleep(20);
      expect(existsSync(ready)).toBe(true);
      const binary = await buildHostBinary();
      const parent = await child(
        "/bin/sh",
        ["-c", '"$1" tell-recover 1 >/dev/null 2>&1 & echo $!', "parent", binary],
        {
          HOME: home,
          PATH: "/nonexistent",
        },
      );
      recoveryPid = Number(parent.stdout.trim());
      const log = join(home, ".devd", "devd.log");
      const recoveryFailure = "tell recovery failed for message 1";
      // The holder's own store open logs a line, so the log may exist: it holds no failure yet.
      expect(existsSync(log) ? readFileSync(log, "utf8") : "").not.toContain(recoveryFailure);
      writeFileSync(join(home, "unlock"), "unlock");
      await held.done;
      await waitForLogMessage(log, recoveryFailure);
      const after = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1000));
      if (!after.ok) throw new Error(after.error.kind);
      expect(after.value.getMessage(1)?.acked_at).toBeNull();
      after.value.close();
    } finally {
      if (recoveryPid) {
        try {
          process.kill(recoveryPid, "SIGKILL");
        } catch {}
      }
      await held.cancel();
    }
  }, 30_000);
});
